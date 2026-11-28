import { RealtimeService } from './realtime.service';
import { UserRole } from '../auth/dto/auth.dto';

describe('Tiempo real — aislamiento por tenant', () => {
  let service: RealtimeService;
  let received: Record<string, string[]>;
  let verify: jest.Mock;

  const connect = (id: string, rol: UserRole, tenantId: string | null) => {
    received[id] = [];
    service
      .createConnection(id, { sub: id, email: 'a@b.ec', rol, tenantId })
      .subscribe((e) => received[id].push(e.event));
  };
  const whoGot = (event: string) =>
    Object.keys(received).filter((id) => received[id].includes(event));

  beforeEach(() => {
    verify = jest.fn();
    service = new RealtimeService(
      { verify } as any,
      { get: () => 'secret' } as any,
    );
    received = {};
    connect('a', UserRole.ADMIN, 'ten-a');
    connect('b', UserRole.USER, 'ten-b');
    connect('huerfano', UserRole.USER, null);
    connect('super', UserRole.SUPERADMIN, null);
  });

  const eventos: Array<[string, (p: any) => void]> = [
    ['comprobante.autorizado', (p) => service.handleComprobanteAutorizado(p)],
    ['comprobante.rechazado', (p) => service.handleComprobanteRechazado(p)],
    ['comprobante.creado', (p) => service.handleComprobanteCreado(p)],
    ['comprobante.anulado', (p) => service.handleComprobanteAnulado(p)],
    [
      'comprobante.persistencia_fallida',
      (p) => service.handleComprobantePersistenciaFallida(p),
    ],
    ['certificado.subido', (p) => service.handleCertificadoSubido(p)],
    ['certificado.eliminado', (p) => service.handleCertificadoEliminado(p)],
  ];

  describe.each(eventos)('%s', (evento, emit) => {
    it('solo llega al tenant dueño y a SUPERADMIN', () => {
      emit({ tenantId: 'ten-a', claveAcceso: 'c' });
      expect(whoGot(evento)).toEqual(['a', 'super']);
    });

    it.each([undefined, null, ''])(
      'con tenantId=%p solo llega a SUPERADMIN',
      (tenantId) => {
        emit({ tenantId, claveAcceso: 'c' });
        expect(whoGot(evento)).toEqual(['super']);
      },
    );
  });

  it.each([
    ['plantilla.creada', () => service.handlePlantillaCreada({ id: 'p' })],
    [
      'plantilla.eliminada',
      () => service.handlePlantillaEliminada({ id: 'p' }),
    ],
  ])('%s es global', (evento, emit) => {
    emit();
    expect(whoGot(evento)).toEqual(['a', 'b', 'huerfano', 'super']);
  });

  it('no acepta un refresh token', () => {
    verify.mockReturnValue({ sub: 'u', type: 'refresh' });
    expect(service.validateToken('t')).toBeNull();
  });

  it('acepta un access token', () => {
    verify.mockReturnValue({ sub: 'u', type: 'access' });
    expect(service.validateToken('t')).toMatchObject({ sub: 'u' });
  });

  it('una conexión cerrada deja de recibir', () => {
    service.removeConnection('a');
    service.handleComprobanteAnulado({ tenantId: 'ten-a' });
    expect(whoGot('comprobante.anulado')).toEqual(['super']);
  });
});
