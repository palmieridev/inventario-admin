import type {
  AperturaConfirmada, CuentaSesion, Existencia, JornadaAbierta, RegistroApertura,
} from '@inventario/contracts';
import { ErrorApi, solicitar } from './api';
import { fechaJornada, validarCantidad } from './cantidades';
import { cargarCatalogo, nombreElemento } from './catalogo';
import { consultarJornadasAbiertas } from './consultas';
import { advertirCapturaSinGuardar } from './formularios';
import { rutaHistorialElemento, rutaMovimiento } from './rutas-inventario';
import { mensajeError, mostrarAviso, revisarSesion } from './sesion';

export function claveConteo(sesion: CuentaSesion, id: string): string {
  return ['apertura', sesion.negocioId, sesion.id, id].join(':');
}

export async function iniciarConteo(sesion: CuentaSesion): Promise<void> {
  const id = new URLSearchParams(location.search).get('elemento');
  const noDisponible = document.querySelector<HTMLElement>('#detalle-no-disponible')!;
  if (!id) {
    mostrarAviso(noDisponible, 'Elige un artículo del inventario para registrar su conteo inicial.');
    return;
  }

  const claveLocal = claveConteo(sesion, id);
  const guardado = sessionStorage.getItem(claveLocal);
  let pendiente = guardado ? JSON.parse(guardado) as RegistroApertura : undefined;
  const definicionPendiente = pendiente?.definicion;

  // Una apertura confirmada puede recuperarse aunque el elemento ya no esté en el catálogo operativo.
  const catalogo = definicionPendiente ? undefined : await cargarCatalogo();
  const elemento = catalogo?.elementos.find((entrada) => entrada.id === id);
  const unidadId = pendiente?.unidadId ?? elemento?.unidadId;
  const unidad = definicionPendiente?.unidad ?? (unidadId && catalogo?.unidades.get(unidadId));
  if ((!pendiente && !elemento) || !unidad) {
    noDisponible.hidden = false;
    return;
  }

  let existencia: Existencia | null = null;
  let jornadas: JornadaAbierta[] = [];
  if (!pendiente && elemento?.activo) {
    const [saldo, abiertas] = await Promise.all([
      solicitar<{ existencia: Existencia | null }>('/inventario/elementos/' + elemento.id + '/existencia'),
      consultarJornadasAbiertas(),
    ]);
    existencia = saldo.existencia;
    jornadas = abiertas;
  } else if (!pendiente && elemento) {
    const saldo = await solicitar<{ existencia: Existencia | null }>('/inventario/elementos/' + elemento.id + '/existencia');
    existencia = saldo.existencia;
  }

  const definicion = definicionPendiente ?? elemento;
  const titulo = definicion ? nombreElemento(definicion) : 'Elemento del conteo pendiente';
  const detalle = document.querySelector<HTMLElement>('#detalle-conteo')!;
  const estado = document.querySelector<HTMLElement>('#estado-conteo')!;
  const confirmacion = document.querySelector<HTMLElement>('#confirmacion-conteo')!;
  const formulario = document.querySelector<HTMLFormElement>('#formulario-conteo')!;
  const cantidad = formulario.querySelector<HTMLInputElement>('#cantidad')!;
  const jornada = formulario.querySelector<HTMLSelectElement>('#jornada')!;
  const boton = formulario.querySelector<HTMLButtonElement>('button')!;
  const etiquetaBoton = boton.querySelector('span')!;
  const selectorJornada = formulario.querySelector<HTMLElement>('#selector-jornada')!;
  const jornadaFija = formulario.querySelector<HTMLElement>('#jornada-conteo')!;
  const errorJornada = formulario.querySelector<HTMLElement>('#error-jornada')!;
  const errorCantidad = formulario.querySelector<HTMLElement>('#error-cantidad')!;
  const errorConteo = formulario.querySelector<HTMLElement>('#error-conteo')!;
  const recargar = document.querySelector<HTMLButtonElement>('#recargar-conteo')!;

  const mensajePendiente = 'La confirmación está pendiente. Reintenta para verificar el mismo conteo.';

  function mostrarPendiente(mensaje = mensajePendiente) {
    if (!pendiente) return;
    cantidad.value = pendiente.cantidad;
    cantidad.readOnly = true;
    jornada.disabled = true;
    selectorJornada.hidden = true;
    jornadaFija.hidden = true;
    etiquetaBoton.textContent = 'Reintentar confirmación';
    mostrarAviso(estado, mensaje);
  }

  document.querySelector<HTMLElement>('#elemento-conteo')!.textContent = titulo;
  document.querySelector<HTMLElement>('#unidad-conteo')!.textContent =
    'Unidad de control: ' + unidad.nombre + ' (' + unidad.simbolo + ')';
  detalle.hidden = false;
  if (existencia) {
    const actualizacion = detalle.querySelector<HTMLElement>('#actualizacion-conteo')!;
    const fecha = actualizacion.querySelector('time')!;
    fecha.dateTime = existencia.actualizadaEn;
    fecha.textContent = fechaJornada.format(new Date(existencia.actualizadaEn));
    actualizacion.hidden = false;
    mostrarEnlace('#historial-elemento', rutaHistorialElemento(id));
  }
  if (elemento?.activo && existencia && jornadas.length) mostrarAccesoMovimientos(elemento.id, existencia.cantidad);

  function mostrarEnlace(selector: string, href: string): void {
    const enlace = document.querySelector<HTMLAnchorElement>(selector)!;
    enlace.href = href;
    enlace.hidden = false;
  }

  function mostrarAccesoMovimientos(elementoId: string, saldo: string): void {
    if (/[1-9]/.test(saldo)) mostrarEnlace('#salida-elemento', rutaMovimiento('salida', elementoId));
    else mostrarEnlace('#entrada-elemento', rutaMovimiento('compra', elementoId));
    mostrarEnlace('#movimientos-elemento', rutaMovimiento(undefined, elementoId));
  }

  if (!pendiente && (!elemento?.activo || existencia || jornadas.length === 0)) {
    if (!elemento?.activo || existencia) document.querySelector('h1')!.textContent = 'Detalle del artículo';
    const saldo = existencia ? 'Existencia registrada: ' + existencia.cantidad + ' ' + unidad.simbolo + '.' : '';
    if (!elemento?.activo) {
      mostrarAviso(estado, ['Artículo inactivo. Debe estar activo para registrar un conteo o movimiento.', saldo].filter(Boolean).join(' '));
      if (sesion.rol === 'admin') {
        mostrarEnlace('#editar-conteo', '/inventario/catalogo/?' + new URLSearchParams({ editar: id }));
      }
    } else {
      mostrarAviso(estado, saldo || 'Sin conteo inicial.');
      document.querySelector<HTMLElement>('#sin-jornada')!.hidden = jornadas.length > 0;
    }
    return;
  }

  // El formulario conserva el dato exacto como texto hasta que lo valide el servidor.
  cantidad.inputMode = unidad.decimales === 0 ? 'numeric' : 'decimal';
  document.querySelector<HTMLElement>('#simbolo-cantidad')!.textContent = '(' + unidad.simbolo + ')';
  document.querySelector<HTMLElement>('#ayuda-cantidad')!.textContent = unidad.decimales === 0
    ? 'Escribe una cantidad entera.'
    : 'Usa punto o coma decimal. Se admiten hasta ' + unidad.decimales + ' decimales.';

  const primeraJornada = jornadas[0];
  if (jornadas.length > 1) jornada.add(new Option('Selecciona una jornada', ''));
  for (const turno of jornadas) {
    jornada.add(new Option(fechaJornada.format(new Date(turno.iniciadaEn)), turno.id));
  }
  if (jornadas.length === 1 && primeraJornada) {
    jornadaFija.textContent = 'Jornada iniciada el ' + fechaJornada.format(new Date(primeraJornada.iniciadaEn));
  }
  selectorJornada.hidden = jornadas.length <= 1;
  jornada.required = jornadas.length > 1;
  jornadaFija.hidden = jornadas.length !== 1;
  formulario.hidden = false;
  if (!pendiente) mostrarAviso(estado, 'Cuenta las unidades que tienes ahora e ingresa el total.');
  mostrarPendiente();
  advertirCapturaSinGuardar(formulario, () => Boolean(pendiente) || boton.disabled);

  formulario.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    if (boton.disabled) return;
    for (const aviso of [errorCantidad, errorJornada, errorConteo]) mostrarAviso(aviso, '');
    cantidad.removeAttribute('aria-invalid');

    if (!pendiente) {
      if (!elemento) return;
      let valor: string;
      try {
        valor = validarCantidad(cantidad.value, unidad);
      } catch (error) {
        cantidad.setAttribute('aria-invalid', 'true');
        mostrarAviso(errorCantidad, (error as Error).message);
        cantidad.focus();
        return;
      }
      const intento: RegistroApertura = {
        elementoId: elemento.id,
        unidadId: elemento.unidadId,
        jornadaId: jornada.value,
        cantidad: valor,
        claveReintento: crypto.randomUUID(),
        definicion: {
          nombre: elemento.nombre,
          variante: elemento.variante,
          categoria: elemento.categoria,
          unidad: { nombre: unidad.nombre, simbolo: unidad.simbolo, decimales: unidad.decimales },
        },
      };
      try {
        sessionStorage.setItem(claveLocal, JSON.stringify(intento));
      } catch {
        mostrarAviso(errorConteo, 'No se pudo guardar la captura para reintentar. Revisa el almacenamiento del navegador.');
        errorConteo.focus();
        return;
      }
      pendiente = intento;
    }

    boton.disabled = true;
    mostrarPendiente('Confirmando el conteo…');
    etiquetaBoton.textContent = 'Confirmando…';
    try {
      const solicitud = pendiente.definicion ? pendiente : { ...pendiente, soloConfirmada: true };
      const apertura = await solicitar<AperturaConfirmada>('/inventario/aperturas', 'POST', solicitud);
      sessionStorage.removeItem(claveLocal);
      formulario.hidden = true;
      mostrarAviso(estado, '');
      mostrarAviso(confirmacion, 'Conteo confirmado de ' + titulo + ': ' + apertura.cantidad + ' ' + unidad.simbolo + '.');
      mostrarAccesoMovimientos(apertura.elementoId, apertura.cantidad);
      mostrarEnlace('#historial-elemento', rutaHistorialElemento(apertura.elementoId));
      confirmacion.focus();
    } catch (error) {
      if (revisarSesion(error)) return;
      boton.disabled = false;
      if (error instanceof ErrorApi && error.estado >= 400 && error.estado < 500 && error.estado !== 408) {
        sessionStorage.removeItem(claveLocal);
        pendiente = undefined;
        cantidad.readOnly = false;
        jornada.disabled = false;
        selectorJornada.hidden = jornadas.length <= 1;
        jornadaFija.hidden = jornadas.length !== 1;
        etiquetaBoton.textContent = 'Confirmar conteo inicial';
        mostrarAviso(estado, '');
        const mensaje = mensajeError(error);
        if (error.codigo === 'datos_invalidos' && mensaje.startsWith('La cantidad')) {
          cantidad.setAttribute('aria-invalid', 'true');
          mostrarAviso(errorCantidad, mensaje);
          cantidad.focus();
        } else if (error.codigo === 'jornada_cerrada' || error.codigo === 'jornada_no_iniciada') {
          mostrarAviso(selectorJornada.hidden ? errorConteo : errorJornada,
            mensaje + ' Vuelve a consultar las jornadas abiertas.');
        } else {
          mostrarAviso(errorConteo, mensaje);
        }
        if (jornadas.length === 0 ||
          ['apertura_existente', 'elemento_inactivo', 'catalogo_cambiado', 'jornada_cerrada', 'jornada_no_iniciada'].includes(error.codigo)) {
          boton.disabled = true;
          recargar.hidden = false;
        }
        if (!errorConteo.hidden) errorConteo.focus();
        else if (!errorJornada.hidden) jornada.focus();
      } else {
        mostrarPendiente();
        mostrarAviso(errorConteo, mensajeError(error));
        errorConteo.focus();
      }
    }
  });
}
