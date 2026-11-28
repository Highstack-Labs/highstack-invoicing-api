import { generateKeyPairSync } from 'node:crypto';
import * as forge from 'node-forge';

/** Genera un P12 autofirmado real para pruebas. */
export function crearP12(
  password: string,
  options: { cn?: string; notBefore?: Date; notAfter?: Date } = {},
): Buffer {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const key = forge.pki.privateKeyFromPem(privateKey);

  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(key.n, key.e);
  cert.serialNumber = '01';
  cert.validity.notBefore =
    options.notBefore ?? new Date(Date.now() - 86_400_000);
  cert.validity.notAfter =
    options.notAfter ?? new Date(Date.now() + 365 * 86_400_000);
  const subject = [
    { name: 'commonName', value: options.cn ?? 'CLINICA DE PRUEBA' },
    { name: 'organizationName', value: 'Pruebas' },
    { name: 'countryName', value: 'EC' },
  ];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([{ name: 'basicConstraints', cA: false }]);
  cert.sign(key, forge.md.sha256.create());

  const asn1 = forge.pkcs12.toPkcs12Asn1(key, [cert], password, {
    algorithm: '3des',
  });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}
