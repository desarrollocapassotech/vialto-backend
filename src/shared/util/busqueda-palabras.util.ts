/**
 * Buscador general de los listados (`q`): parte el texto en palabras (máx. 5).
 * Cada palabra tiene que aparecer en algún campo: el service arma un `OR` por palabra
 * y los junta con `AND`.
 */
export function palabrasBusqueda(q: string | undefined | null): string[] {
  return (q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 5);
}

/** `AND` de un `OR` por palabra sobre los campos de texto dados (contains, sin mayúsculas). */
export function whereBusquedaPalabras<T>(q: string | undefined | null, campos: string[]): T[] {
  return palabrasBusqueda(q).map(
    (p) =>
      ({
        OR: campos.map((c) => ({ [c]: { contains: p, mode: 'insensitive' } })),
      }) as T,
  );
}
