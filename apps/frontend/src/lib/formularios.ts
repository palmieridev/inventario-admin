import { mostrarAviso } from './sesion';

export function limpiarFormulario(formulario: HTMLFormElement): void {
  formulario.querySelectorAll<HTMLElement>('.error').forEach((aviso) => mostrarAviso(aviso, ''));
  formulario.querySelectorAll('[aria-invalid]').forEach((campo) => campo.removeAttribute('aria-invalid'));
}

export function errorCampo(campo: HTMLInputElement | HTMLSelectElement, mensaje: string): void {
  const aviso = document.getElementById('error-' + campo.id);
  if (aviso) mostrarAviso(aviso, mensaje);
  campo.setAttribute('aria-invalid', 'true');
  campo.focus();
}

export function textoValido(texto: string, maximo: number): boolean {
  return texto.length > 0 && [...texto].length <= maximo && !/[\p{Cc}\p{Cs}]/u.test(texto);
}

export function cuentaValida(cuenta: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{2,63}$/i.test(cuenta);
}

export function contrasenaNuevaValida(contrasena: string): boolean {
  return !!contrasena.trim() && [...contrasena].length >= 12 && new TextEncoder().encode(contrasena).length <= 256;
}

export function advertirCapturaSinGuardar(formulario: HTMLFormElement, estaGuardada: () => boolean): void {
  formulario.addEventListener('input', () => {
    window.addEventListener('beforeunload', (evento) => {
      if (formulario.hidden || estaGuardada()) return;
      evento.preventDefault();
    });
  }, { once: true });
}
