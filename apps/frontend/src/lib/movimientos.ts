import {
  type CausaMerma, type CuentaSesion, type Elemento, type Existencia,
  type LineaMovimiento,
  type MovimientoConfirmado, type RegistroMovimiento, type TipoMovimiento, type Unidad,
} from '@inventario/contracts';
import { ErrorApi, solicitar } from './api';
import { fechaJornada, validarCantidad } from './cantidades';
import { cargarCatalogo, nombreElemento } from './catalogo';
import { causas } from './causas-merma';
import { consultarExistencias, consultarJornadasAbiertas } from './consultas';
import { advertirCapturaSinGuardar, errorCampo, limpiarFormulario, textoValido } from './formularios';
import { rutaConteo, rutaHistorialElemento, rutaMovimiento } from './rutas-inventario';
import { mensajeError, mostrarAviso, revisarSesion } from './sesion';

const rutaApi = '/inventario/movimientos';
export const opciones = {
  salida: {
    titulo: 'Registrar salida', descripcion: 'Venta, muestra o regalo', icono: 'salida',
    cantidad: 'Cantidad que sale', confirmar: 'Confirmar salida',
  },
  compra: {
    titulo: 'Registrar entrada', descripcion: 'Compra o reposición', icono: 'entrada',
    cantidad: 'Cantidad que entra', confirmar: 'Confirmar entrada',
  },
  tanda: {
    titulo: 'Registrar tanda', descripcion: 'Productos preparados e insumos utilizados', icono: 'tanda',
    cantidad: 'Cantidad obtenida', confirmar: 'Confirmar tanda completa',
  },
  consumo: {
    titulo: 'Registrar consumo', descripcion: 'Uso en el puesto o por el personal', icono: 'consumo',
    cantidad: 'Cantidad consumida', confirmar: 'Confirmar consumo',
  },
  merma: {
    titulo: 'Registrar merma', descripcion: 'Retiro por pérdida o daño', icono: 'merma',
    cantidad: 'Cantidad que se retira', confirmar: 'Confirmar merma',
  },
  ajuste: {
    titulo: 'Corregir existencia', descripcion: 'Ajuste tras contar físicamente', icono: 'ajustes',
    cantidad: 'Conteo físico', confirmar: 'Confirmar corrección',
  },
} as const satisfies Record<TipoMovimiento, {
  titulo: string; descripcion: string; icono: string; cantidad: string; confirmar: string;
}>;

const motivosSalida = ['Venta', 'Muestra', 'Regalo', 'Otra salida'];
const motivosConsumo = ['Consumo del personal', 'Uso en el puesto', 'Otro consumo'];
const rechazosDefinitivos = new Set([
  'datos_invalidos', 'acceso_denegado', 'no_encontrado', 'reintento_distinto', 'jornada_cerrada',
  'jornada_no_iniciada', 'elemento_inactivo', 'conteo_requerido', 'saldo_cambiado', 'saldo_insuficiente',
  'saldo_excedido',
]);

type Captura = keyof typeof opciones;
type Detalles = Record<string, { nombre: string; simbolo: string }>;
interface Intento {
  solicitud: RegistroMovimiento & { tipo: Captura };
  detalles: Detalles;
}

export function claveMovimiento(sesion: CuentaSesion): string {
  return ['movimiento', sesion.negocioId, sesion.id].join(':');
}

function esCaptura(tipo: string | null): tipo is Captura {
  return tipo !== null && Object.hasOwn(opciones, tipo);
}

export async function iniciarMovimientos(sesion: CuentaSesion): Promise<void> {
  const parametros = new URLSearchParams(location.search);
  const seleccion = parametros.get('tipo');
  const preseleccion = parametros.get('elemento');
  const claveLocal = claveMovimiento(sesion);
  const guardado = await leerPendiente();
  let pendiente = guardado;
  let guardando = false;

  function conBloqueo<T>(operacion: () => T): Promise<T> {
    return navigator.locks.request(claveLocal, operacion);
  }

  function leerLocal(): Intento | undefined {
    const datos = localStorage.getItem(claveLocal);
    return datos ? JSON.parse(datos) as Intento : undefined;
  }

  async function leerPendiente(): Promise<Intento | undefined> {
    const anterior = sessionStorage.getItem(claveLocal);
    if (!anterior) return leerLocal();
    return conBloqueo(() => {
      const previo = JSON.parse(anterior) as Intento;
      const local = leerLocal();
      if (!local) localStorage.setItem(claveLocal, anterior);
      if (!local || local.solicitud.claveReintento === previo.solicitud.claveReintento) {
        sessionStorage.removeItem(claveLocal);
      }
      return local ?? previo;
    });
  }

  function eliminarIntento(intento: Intento): Promise<void> {
    return conBloqueo(() => {
      // Otra pestaña pudo resolver este intento y guardar uno nuevo.
      if (leerLocal()?.solicitud.claveReintento === intento.solicitud.claveReintento) {
        localStorage.removeItem(claveLocal);
      }
    });
  }
  const tipo = pendiente?.solicitud.tipo ?? seleccion;
  const titulo = document.querySelector<HTMLElement>('#titulo-movimiento')!;
  const aviso = document.querySelector<HTMLElement>('#aviso-movimiento')!;
  const error = document.querySelector<HTMLElement>('#error-movimiento')!;
  const formulario = document.querySelector<HTMLFormElement>('#formulario-movimiento')!;
  const boton = formulario.querySelector<HTMLButtonElement>('button[type=submit]')!;
  const etiquetaBoton = boton.querySelector('span')!;
  const panelPendiente = document.querySelector<HTMLElement>('#movimiento-pendiente')!;
  const reintentar = document.querySelector<HTMLButtonElement>('#reintentar-movimiento')!;
  const reenviar = document.querySelector<HTMLButtonElement>('#reenviar-movimiento')!;
  const nuevo = document.querySelector<HTMLAnchorElement>('#nuevo-movimiento')!;
  const historial = document.querySelector<HTMLAnchorElement>('#historial-movimiento')!;
  const volver = document.querySelector<HTMLAnchorElement>('#volver-a-capturar')!;
  const cambiarTipo = document.querySelector<HTMLAnchorElement>('#cambiar-tipo-movimiento')!;

  const administra = sesion.rol === 'admin';
  const opcion = esCaptura(tipo) && (tipo !== 'ajuste' || administra) ? opciones[tipo] : undefined;
  if (opcion) {
    titulo.textContent = opcion.titulo;
    etiquetaBoton.textContent = opcion.confirmar;
  }
  if (esCaptura(tipo)) volver.href = rutaMovimiento(tipo, preseleccion);
  let enviando = false;

  function mostrarPendiente(intento: Intento, sinConfirmacion = false): void {
    describirIntento(intento);
    panelPendiente.hidden = false;
    reintentar.hidden = sinConfirmacion;
    reenviar.hidden = !sinConfirmacion;
    mostrarAviso(aviso, sinConfirmacion
      ? 'El servidor aún no encuentra esta captura. Revisa los datos antes de reenviarla.'
      : 'La confirmación está pendiente. Consulta el resultado de esta captura.');
  }

  async function enviar(soloConsultar: boolean): Promise<void> {
    if (enviando || !pendiente) return;
    const intento = pendiente;
    enviando = true;
    formulario.hidden = true;
    panelPendiente.hidden = true;
    cambiarTipo.hidden = true;
    mostrarAviso(error, '');
    mostrarAviso(aviso, 'Esperando confirmación del servidor…');

    try {
      const solicitud = soloConsultar ? { ...intento.solicitud, soloConfirmada: true } : intento.solicitud;
      const resultado = await solicitar<MovimientoConfirmado>(rutaApi, 'POST', solicitud);
      await eliminarIntento(intento);
      pendiente = undefined;
      mostrarAviso(aviso, '');
      mostrarConfirmacion(resultado, intento.detalles);
      historial.href = resultado.lineas.length === 1
        ? rutaHistorialElemento(resultado.lineas[0]!.elementoId) : '/inventario/historial/';
      historial.hidden = false;
      nuevo.hidden = false;
    } catch (fallo) {
      if (revisarSesion(fallo)) return;
      if (soloConsultar && fallo instanceof ErrorApi && fallo.codigo === 'movimiento_no_confirmado') {
        mostrarPendiente(intento, true);
        reenviar.focus();
        return;
      }

      mostrarAviso(error, mensajeError(fallo));
      const rechazo = fallo instanceof ErrorApi && fallo.estado !== 408 && rechazosDefinitivos.has(fallo.codigo);
      if (rechazo && await eliminarIntento(intento).then(() => true, () => false)) {
        pendiente = undefined;
        mostrarAviso(aviso, '');
        const recargar = Boolean(guardado) || ['jornada_cerrada', 'jornada_no_iniciada', 'saldo_cambiado',
          'elemento_inactivo', 'conteo_requerido'].includes(fallo.codigo);
        volver.hidden = !recargar;
        formulario.hidden = recargar;
        cambiarTipo.hidden = recargar;
      } else {
        mostrarPendiente(intento);
      }
      error.focus();
    } finally {
      enviando = false;
    }
  }

  reintentar.addEventListener('click', () => void enviar(true));
  reenviar.addEventListener('click', () => void enviar(false));
  if (pendiente) {
    mostrarPendiente(pendiente);
    return;
  }

  const [{ elementos, unidades }, jornadas, existencias] = await Promise.all([
    cargarCatalogo(),
    consultarJornadasAbiertas(),
    consultarExistencias(),
  ]);
  if (jornadas.length === 0) {
    document.querySelector<HTMLElement>('#sin-jornada')!.hidden = false;
    return;
  }

  const activos = elementos.filter((elemento) => elemento.activo && unidades.has(elemento.unidadId));
  const saldos = new Map(existencias.map(({ elementoId, existencia }) => [elementoId, existencia]));
  const contados = activos.filter(({ id, unidadId }) => saldos.get(id)?.unidadId === unidadId);
  const seleccionado = activos.find(({ id }) => id === preseleccion);
  const verInventario = document.querySelector<HTMLAnchorElement>('#ver-inventario-movimiento')!;
  cambiarTipo.href = rutaMovimiento(undefined, preseleccion);
  if (preseleccion && !contados.some(({ id }) => id === preseleccion)) {
    if (seleccionado && saldos.get(preseleccion) === null) {
      mostrarAviso(aviso, nombreElemento(seleccionado) + ' está sin conteo inicial. Registra el total que tienes para poder capturar movimientos.');
      const enlace = document.querySelector<HTMLAnchorElement>('#ir-a-conteo')!;
      enlace.href = rutaConteo(preseleccion);
      enlace.hidden = false;
    } else {
      const inactivo = elementos.find(({ id, activo }) => id === preseleccion && !activo);
      mostrarAviso(aviso, inactivo ? nombreElemento(inactivo) + ' está inactivo. Elige un artículo activo del inventario.'
        : 'El artículo seleccionado no está listo para registrar movimientos. Consulta su estado en el inventario.');
      verInventario.hidden = false;
    }
    return;
  }
  if (!contados.length) {
    mostrarAviso(aviso, activos.length ? 'Aún no hay artículos con conteo inicial. Ve al inventario para registrar el primero.'
      : 'Se necesita un artículo activo para registrar un movimiento. Revisa el catálogo del inventario.');
    verInventario.hidden = false;
    return;
  }

  if (!opcion || !esCaptura(tipo)) {
    if (tipo) {
      mostrarAviso(aviso, tipo === 'ajuste' ? 'Solo el propietario o encargado puede confirmar correcciones. Elige otro movimiento.'
        : 'El tipo de movimiento de este enlace no está disponible. Elige una opción.');
    } else if (seleccionado) {
      mostrarAviso(aviso, 'Artículo seleccionado: ' + nombreElemento(seleccionado) + '.');
    }
    const menu = document.querySelector<HTMLElement>('#tipos-movimiento')!;
    for (const enlace of menu.querySelectorAll<HTMLAnchorElement>('a[data-tipo]')) {
      const valor = enlace.dataset.tipo as Captura;
      enlace.hidden = valor === 'ajuste' && !administra;
      enlace.href = rutaMovimiento(valor, preseleccion);
    }
    menu.hidden = false;
    return;
  }

  const productos = tipo === 'tanda' ? contados.filter((elemento) => elemento.categoria === 'preparado') : contados;
  if (!productos.length) {
    mostrarAviso(aviso, 'Para registrar una tanda, cuenta primero un producto preparado desde el inventario.');
    verInventario.hidden = false;
    cambiarTipo.hidden = false;
    return;
  }
  if (seleccionado && !productos.includes(seleccionado)) {
    mostrarAviso(aviso, 'Selecciona el producto preparado que obtuviste en la tanda.');
  }

  const turno = formulario.querySelector<HTMLSelectElement>('#jornada-movimiento')!;
  const unica = jornadas.length === 1 ? jornadas[0] : undefined;
  if (!unica) turno.add(new Option('Selecciona una jornada', ''));
  for (const jornada of jornadas) turno.add(new Option(fechaJornada.format(new Date(jornada.iniciadaEn)), jornada.id));
  if (unica) {
    formulario.querySelector<HTMLElement>('#selector-turno')!.hidden = true;
    mostrarAviso(formulario.querySelector<HTMLElement>('#turno-movimiento')!,
      'Jornada iniciada el ' + fechaJornada.format(new Date(unica.iniciadaEn)));
  }

  const grupoProductos = formulario.querySelector<HTMLFieldSetElement>('#productos-movimiento')!;
  const grupoInsumos = formulario.querySelector<HTMLFieldSetElement>('#insumos-movimiento')!;
  const plantilla = document.querySelector<HTMLTemplateElement>('#linea-movimiento')!;
  const motivo = formulario.querySelector<HTMLSelectElement>('#motivo')!;
  const motivoAjuste = formulario.querySelector<HTMLInputElement>('#motivo-ajuste')!;
  const correccion = tipo === 'ajuste';
  if (correccion) {
    formulario.querySelector<HTMLElement>('#leyenda-productos')!.textContent = 'Saldo y conteo';
    formulario.querySelector<HTMLElement>('#campo-motivo-ajuste')!.hidden = false;
    motivoAjuste.required = true;
  }
  const observacion = formulario.querySelector<HTMLInputElement>('#observacion')!;
  let secuencia = 0;
  let versionAjuste: string | undefined;

  if (tipo === 'tanda') {
    formulario.querySelector<HTMLElement>('#leyenda-productos')!.textContent = 'Productos obtenidos';
    grupoInsumos.hidden = false;
    habilitarLineas(grupoProductos, productos, 'Producto obtenido', opcion.cantidad, true);
    habilitarLineas(grupoInsumos, contados.filter((elemento) => elemento.categoria === 'insumo'),
      'Insumo utilizado', 'Cantidad utilizada', false);
  }

  const razones = tipo === 'merma' ? Object.entries(causas) :
    (tipo === 'salida' ? motivosSalida : tipo === 'consumo' ? motivosConsumo : []).map((valor) => [valor, valor]);
  if (razones.length) {
    formulario.querySelector<HTMLElement>('#campo-motivo')!.hidden = false;
    if (tipo === 'merma') formulario.querySelector<HTMLLabelElement>('label[for=motivo]')!.textContent = 'Causa de merma';
    motivo.required = true;
    motivo.add(new Option('Selecciona una opción', ''));
    for (const [valor, etiqueta] of razones) motivo.add(new Option(etiqueta, valor));
  }
  formulario.querySelector<HTMLElement>('#campo-observacion')!.hidden = tipo !== 'merma';

  agregarLinea(grupoProductos, productos, tipo === 'tanda' ? 'Producto obtenido' : 'Elemento',
    opcion.cantidad, false, preseleccion);
  if (tipo === 'salida') {
    mostrarAviso(aviso, 'Puedes agrupar varias ventas. Ingresa la cantidad total que salió y selecciona Venta como motivo.');
  }
  cambiarTipo.hidden = false;
  formulario.hidden = false;
  advertirCapturaSinGuardar(formulario, () => Boolean(pendiente));

  function habilitarLineas(
    grupo: HTMLFieldSetElement, disponibles: Elemento[], etiqueta: string, cantidad: string, primeraObligatoria: boolean,
  ): void {
    const agregar = grupo.querySelector<HTMLButtonElement>('.agregar')!;
    const maximo = Math.min(disponibles.length, 100);
    const contenedor = grupo.querySelector<HTMLElement>('.lineas')!;
    const actualizar = () => { agregar.hidden = contenedor.childElementCount >= maximo; };
    agregar.hidden = maximo <= Number(primeraObligatoria);
    agregar.addEventListener('click', () => {
      agregarLinea(grupo, disponibles, etiqueta, cantidad, true).focus();
      actualizar();
    });
    contenedor.addEventListener('click', (evento) => {
      const boton = evento.target instanceof Element ? evento.target.closest<HTMLButtonElement>('.quitar') : null;
      if (!boton) return;
      const linea = boton.closest('.linea')!;
      const siguiente = linea.nextElementSibling ?? linea.previousElementSibling;
      linea.remove();
      actualizar();
      (siguiente?.querySelector('.elemento') as HTMLSelectElement | null ?? agregar).focus();
    });
  }

  function agregarLinea(
    grupo: HTMLFieldSetElement, disponibles: Elemento[], etiqueta: string, etiquetaCantidad: string,
    permiteQuitar: boolean, seleccionado?: string | null,
  ): HTMLSelectElement {
    const frag = plantilla.content.cloneNode(true) as DocumentFragment;
    const selector = frag.querySelector<HTMLSelectElement>('.elemento')!;
    const cantidad = frag.querySelector<HTMLInputElement>('.cantidad')!;
    const labelElemento = frag.querySelector<HTMLLabelElement>('.etiqueta-elemento')!;
    const labelCantidad = frag.querySelector<HTMLLabelElement>('.etiqueta-cantidad')!;
    const saldo = frag.querySelector<HTMLElement>('.saldo')!;
    const quitar = frag.querySelector<HTMLButtonElement>('.quitar')!;
    const indice = ++secuencia;

    selector.id = 'elemento-' + indice;
    cantidad.id = 'cantidad-' + indice;
    labelElemento.htmlFor = selector.id;
    labelElemento.textContent = etiqueta;
    labelCantidad.htmlFor = cantidad.id;
    saldo.id = 'saldo-' + indice;
    frag.querySelector<HTMLElement>('.error-elemento')!.id = 'error-' + selector.id;
    frag.querySelector<HTMLElement>('.error-cantidad')!.id = 'error-' + cantidad.id;
    selector.setAttribute('aria-describedby', saldo.id + ' error-' + selector.id);
    cantidad.setAttribute('aria-describedby', 'error-' + cantidad.id);
    quitar.hidden = !permiteQuitar;

    selector.add(new Option('Selecciona un elemento', ''));
    for (const elemento of disponibles) selector.add(new Option(nombreElemento(elemento), elemento.id));
    if (seleccionado && disponibles.some((elemento) => elemento.id === seleccionado)) selector.value = seleccionado;
    grupo.querySelector('.lineas')!.append(frag);

    let ultimaConsulta = 0;
    async function actualizarUnidad(): Promise<void> {
      const consulta = ++ultimaConsulta;
      const elemento = disponibles.find((candidato) => candidato.id === selector.value);
      const unidad = elemento && unidades.get(elemento.unidadId);
      cantidad.inputMode = unidad?.decimales === 0 ? 'numeric' : 'decimal';
      labelCantidad.textContent = unidad ? etiquetaCantidad + ' (' + unidad.simbolo + ')' : etiquetaCantidad;
      mostrarAviso(saldo, '');
      if (correccion) {
        versionAjuste = undefined;
        cantidad.disabled = true;
        boton.disabled = true;
      }
      if (!elemento || !unidad) return;
      if (correccion) mostrarAviso(saldo, 'Consultando saldo registrado…');
      try {
        const { existencia } = await solicitar<{ existencia: Existencia | null }>(
          '/inventario/elementos/' + elemento.id + '/existencia',
        );
        if (consulta !== ultimaConsulta || !selector.isConnected) return;
        const saldoVigente = existencia?.unidadId === unidad.id ? existencia : null;
        const mensaje = saldoVigente ? 'Saldo registrado: ' + saldoVigente.cantidad + ' ' + unidad.simbolo :
          existencia ? 'La unidad cambió. Vuelve a abrir la captura.' :
            'Sin conteo inicial. Registra el conteo desde el inventario.';
        mostrarAviso(saldo, mensaje);
        if (correccion && saldoVigente?.version) {
          versionAjuste = saldoVigente.version;
          cantidad.disabled = false;
          boton.disabled = false;
        }
      } catch (fallo) {
        if (consulta === ultimaConsulta && selector.isConnected && !revisarSesion(fallo)) {
          mostrarAviso(saldo, correccion
            ? 'No se pudo consultar el saldo registrado. Vuelve a abrir la captura para reintentar.'
            : 'No se pudo consultar el saldo registrado.');
        }
      }
    }
    selector.addEventListener('change', () => {
      cantidad.value = '';
      limpiarFormulario(formulario);
      void actualizarUnidad();
    });
    void actualizarUnidad();
    return selector;
  }

  formulario.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    if (boton.disabled || pendiente || guardando || enviando) return;
    limpiarFormulario(formulario);
    mostrarAviso(error, '');
    const detalles: Detalles = {};
    const lineas = leerLineas(grupoProductos, contados, unidades, detalles, correccion);
    if (!lineas) return;

    const nota = observacion.value.trim();
    if (nota && !textoValido(nota, 500)) {
      errorCampo(observacion, 'Escribe una observación válida de hasta 500 caracteres.');
      return;
    }
    const base = { jornadaId: turno.value, claveReintento: crypto.randomUUID() };
    let solicitud: Intento['solicitud'];
    switch (tipo) {
      case 'compra':
        solicitud = { ...base, tipo, lineas };
        break;
      case 'tanda': {
        const insumos = leerLineas(grupoInsumos, contados, unidades, detalles);
        if (!insumos) return;
        solicitud = { ...base, tipo, productos: lineas, insumos };
        break;
      }
      case 'merma':
        solicitud = { ...base, tipo, lineas, motivo: motivo.value as CausaMerma, ...(nota && { observacion: nota }) };
        break;
      case 'ajuste': {
        const razon = motivoAjuste.value.trim();
        if (!textoValido(razon, 240)) {
          errorCampo(motivoAjuste, 'Escribe el motivo de la corrección en hasta 240 caracteres.');
          return;
        }
        if (!versionAjuste) return;
        const versionExistencia = versionAjuste;
        solicitud = { ...base, tipo, lineas: lineas.map((linea) => ({ ...linea, versionExistencia })), motivo: razon };
        break;
      }
      case 'salida':
      case 'consumo':
        solicitud = { ...base, tipo, lineas, motivo: motivo.value };
        break;
    }

    const intento = { solicitud, detalles };
    guardando = true;
    try {
      const guardado = await conBloqueo(() => {
        if (leerLocal()) return false;
        localStorage.setItem(claveLocal, JSON.stringify(intento));
        return true;
      });
      if (!guardado) {
        mostrarAviso(error, 'Hay un movimiento pendiente de esta cuenta. Vuelve a abrir la captura para revisarlo.');
        volver.hidden = false;
        error.focus();
        return;
      }
    } catch {
      mostrarAviso(error, 'No se pudo conservar la captura para un reintento. Revisa el almacenamiento del navegador.');
      error.focus();
      return;
    } finally {
      guardando = false;
    }
    pendiente = intento;
    void enviar(false);
  });
}

function leerLineas(
  grupo: HTMLFieldSetElement, elementos: Elemento[], unidades: Map<string, Unidad>, detalles: Detalles,
  admiteCero = false,
): LineaMovimiento[] | undefined {
  const lineas: LineaMovimiento[] = [];
  for (const fila of grupo.querySelectorAll('.linea')) {
    const selector = fila.querySelector<HTMLSelectElement>('.elemento')!;
    const entrada = fila.querySelector<HTMLInputElement>('.cantidad')!;
    const elemento = elementos.find(({ id }) => id === selector.value);
    const unidad = elemento && unidades.get(elemento.unidadId);
    if (!elemento || !unidad) {
      errorCampo(selector, 'Selecciona un elemento disponible.');
      return;
    }
    if (detalles[elemento.id]) {
      errorCampo(selector, 'Este elemento ya aparece en el movimiento. Agrupa la cantidad en una sola línea.');
      return;
    }
    let cantidad: string;
    try {
      cantidad = validarCantidad(entrada.value, unidad, admiteCero);
    } catch (fallo) {
      errorCampo(entrada, (fallo as Error).message);
      return;
    }
    lineas.push({ elementoId: elemento.id, unidadId: unidad.id, cantidad });
    detalles[elemento.id] = { nombre: nombreElemento(elemento), simbolo: unidad.simbolo };
  }
  return lineas;
}

function describirIntento({ solicitud, detalles }: Intento): void {
  const lista = document.querySelector<HTMLElement>('#lineas-pendientes')!;
  const motivo = document.querySelector<HTMLElement>('#motivo-pendiente')!;
  const observacion = document.querySelector<HTMLElement>('#observacion-pendiente')!;
  lista.replaceChildren();

  function agregar(lineas: LineaMovimiento[], prefijo = '') {
    for (const linea of lineas) {
      const { nombre, simbolo } = detalles[linea.elementoId]!;
      const renglon = document.createElement('li');
      renglon.textContent = prefijo + nombre + ' · ' + linea.cantidad + ' ' + simbolo;
      lista.append(renglon);
    }
  }

  if (solicitud.tipo === 'tanda') {
    agregar(solicitud.productos, 'Producto obtenido: ');
    agregar(solicitud.insumos, 'Insumo utilizado: ');
  } else {
    agregar(solicitud.lineas);
  }
  const razon = solicitud.tipo === 'merma' ? causas[solicitud.motivo] : 'motivo' in solicitud ? solicitud.motivo : '';
  mostrarAviso(motivo, razon ? 'Motivo: ' + razon : '');
  mostrarAviso(observacion, solicitud.observacion ? 'Observación: ' + solicitud.observacion : '');
}

function mostrarConfirmacion(resultado: MovimientoConfirmado, detalles: Detalles): void {
  const confirmacion = document.querySelector<HTMLElement>('#movimiento-confirmado')!;
  const correccion = resultado.tipo === 'ajuste';
  document.querySelector<HTMLElement>('#titulo-confirmacion')!.textContent =
    correccion ? 'Corrección confirmada' : 'Movimiento confirmado';
  const fecha = fechaJornada.format(new Date(resultado.registradaEn));
  const motivo = resultado.tipo === 'merma' ? causas[resultado.motivo as CausaMerma] : resultado.motivo;
  document.querySelector<HTMLElement>('#fecha-movimiento')!.textContent = [fecha, motivo].filter(Boolean).join(' · ');
  const lista = document.querySelector<HTMLElement>('#saldos-confirmados')!;
  for (const linea of resultado.lineas) {
    const { nombre, simbolo } = detalles[linea.elementoId]!;
    const renglon = document.createElement('li');
    const saldoAnterior = linea.saldoAnterior + ' ' + simbolo;
    const saldoResultante = linea.saldoResultante + ' ' + simbolo;
    renglon.textContent = correccion
      ? nombre + ' · Saldo anterior: ' + saldoAnterior + ' · Conteo confirmado: ' + saldoResultante +
        ' · Ajuste: ' + linea.variacion + ' ' + simbolo
      : nombre + ': ' + saldoAnterior + ' → ' + saldoResultante;
    lista.append(renglon);
  }
  confirmacion.hidden = false;
  confirmacion.focus();
}
