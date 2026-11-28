/**
 * Acepta la clave pública en PEM (con saltos reales o escritos como `\n`) o
 * en base64 del PEM, que es más cómodo para variables de entorno.
 */
export function parsePublicKey(raw: string): string {
  const value = raw.trim();
  if (!value) return '';

  const pem = value.includes('-----BEGIN')
    ? value.replace(/\\n/g, '\n')
    : Buffer.from(value, 'base64').toString('utf8');

  if (!pem.includes('-----BEGIN') || !pem.includes('PUBLIC KEY-----')) {
    throw new Error(
      'SERVICE_AUTH_PUBLIC_KEY no es una clave pública PEM (ni su base64)',
    );
  }
  return pem;
}
