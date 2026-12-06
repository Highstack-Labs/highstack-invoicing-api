import { Test } from '@nestjs/testing';
import { Job, UnrecoverableError } from 'bullmq';
import { SriEmisionProcessor } from './sri-emision.processor';
import { FacturaService } from '../services/factura.service';
import { NotaCreditoService } from '../services/nota-credito.service';
import { NotaDebitoService } from '../services/nota-debito.service';
import { RetencionService } from '../services/retencion.service';
import { GuiaRemisionService } from '../services/guia-remision.service';
import { IdempotencyService } from '../../../common/idempotency/idempotency.service';
import {
  TenantContext,
  TenantScope,
} from '../../../common/tenant/tenant-context';
import type { EmisionOpciones } from '../services/emision.helpers';
import type { SriEmisionJob } from './sri-emision.job';

/**
 * Tests unitarios para SriEmisionProcessor:
 * delegación por tipo, alcance de tenant y protección contra doble emisión.
 */
describe('SriEmisionProcessor', () => {
  let processor: SriEmisionProcessor;
  let facturaService: jest.Mocked<FacturaService>;
  let notaCreditoService: jest.Mocked<NotaCreditoService>;
  let notaDebitoService: jest.Mocked<NotaDebitoService>;
  let retencionService: jest.Mocked<RetencionService>;
  let guiaRemisionService: jest.Mocked<GuiaRemisionService>;
  let idempotency: jest.Mocked<IdempotencyService>;

  const TENANT_A: TenantScope = { kind: 'tenant', tenantId: 'tenant-a' };
  const CLAVE = '1'.repeat(49);

  function createMockJob(
    data: Partial<SriEmisionJob> & { tipo?: string } = {},
    extra: { attemptsMade?: number; attempts?: number } = {},
  ): Job<SriEmisionJob> {
    const job = {
      id: 'job-test-1',
      data: { tipo: 'FACTURA', dto: {}, scope: TENANT_A, ...data },
      attemptsMade: extra.attemptsMade ?? 0,
      opts: { attempts: extra.attempts ?? 3 },
      updateData: jest.fn(async (nuevo: SriEmisionJob) => {
        job.data = nuevo as any;
      }),
    };
    return job as unknown as Job<SriEmisionJob>;
  }

  /** Simula un servicio que llega a enviar y luego falla. */
  function fallaDespuesDeEnviar(mensaje = 'SRI timeout') {
    return async (_dto: unknown, opciones?: EmisionOpciones) => {
      await opciones!.antesDeEnviar!(CLAVE);
      throw new Error(mensaje);
    };
  }

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [
        SriEmisionProcessor,
        { provide: FacturaService, useValue: { emitirFactura: jest.fn() } },
        {
          provide: NotaCreditoService,
          useValue: { emitirNotaCredito: jest.fn() },
        },
        {
          provide: NotaDebitoService,
          useValue: { emitirNotaDebito: jest.fn() },
        },
        { provide: RetencionService, useValue: { emitirRetencion: jest.fn() } },
        {
          provide: GuiaRemisionService,
          useValue: { emitirGuiaRemision: jest.fn() },
        },
        {
          provide: IdempotencyService,
          useValue: {
            marcarEnvio: jest.fn(),
            completar: jest.fn(),
            fallar: jest.fn(),
          },
        },
      ],
    }).compile();

    processor = module.get(SriEmisionProcessor);
    facturaService = module.get(FacturaService);
    notaCreditoService = module.get(NotaCreditoService);
    notaDebitoService = module.get(NotaDebitoService);
    retencionService = module.get(RetencionService);
    guiaRemisionService = module.get(GuiaRemisionService);
    idempotency = module.get(IdempotencyService);
  });

  describe('delegación', () => {
    it.each([
      ['FACTURA', () => facturaService.emitirFactura],
      ['NOTA_CREDITO', () => notaCreditoService.emitirNotaCredito],
      ['NOTA_DEBITO', () => notaDebitoService.emitirNotaDebito],
      ['RETENCION', () => retencionService.emitirRetencion],
      ['GUIA_REMISION', () => guiaRemisionService.emitirGuiaRemision],
    ])('U-PROC-01: %s delega al servicio correspondiente', async (tipo, fn) => {
      const metodo = fn() as unknown as jest.Mock;
      metodo.mockResolvedValue({ success: true });
      const referencia = { tipo: 'PAGO', id: 'p-1' };

      const result = await processor.process(
        createMockJob({ tipo: tipo as any, referencia }),
      );

      expect(result).toEqual({ success: true });
      expect(metodo).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ referencia }),
      );
    });

    it('U-PROC-02: Tipo no soportado lanza Error', async () => {
      await expect(
        processor.process(createMockJob({ tipo: 'TIPO_DESCONOCIDO' as any })),
      ).rejects.toThrow('Tipo de comprobante no soportado: TIPO_DESCONOCIDO');
    });

    it('U-PROC-03: Error previo al envío se propaga para reintentar', async () => {
      facturaService.emitirFactura.mockRejectedValue(new Error('BD caída'));

      const error = await processor.process(createMockJob()).catch((e) => e);

      expect(error.message).toBe('BD caída');
      expect(error).not.toBeInstanceOf(UnrecoverableError);
    });
  });

  describe('alcance de tenant', () => {
    it('U-PROC-04: emite dentro del tenant del job', async () => {
      let visto: TenantScope | undefined;
      facturaService.emitirFactura.mockImplementation(async () => {
        await Promise.resolve();
        visto = TenantContext.get();
        return {} as any;
      });

      await processor.process(createMockJob());

      expect(visto).toEqual(TENANT_A);
      expect(TenantContext.get()).toBeUndefined();
    });

    it('U-PROC-05: jobs concurrentes de distintos tenants no se mezclan', async () => {
      const vistos: Array<[string, string]> = [];
      facturaService.emitirFactura.mockImplementation(async (dto: any) => {
        await new Promise((r) => setTimeout(r, dto.espera));
        vistos.push([dto.quien, (TenantContext.get() as any).tenantId]);
        return {} as any;
      });

      await Promise.all([
        processor.process(
          createMockJob({ dto: { quien: 'a', espera: 20 } as any }),
        ),
        processor.process(
          createMockJob({
            dto: { quien: 'b', espera: 1 } as any,
            scope: { kind: 'tenant', tenantId: 'tenant-b' },
          }),
        ),
      ]);

      expect(vistos).toEqual([
        ['b', 'tenant-b'],
        ['a', 'tenant-a'],
      ]);
    });

    it('U-PROC-06: un job sin tenant se descarta sin emitir', async () => {
      const job = createMockJob({ scope: undefined });

      await expect(processor.process(job)).rejects.toThrow(UnrecoverableError);
      expect(facturaService.emitirFactura).not.toHaveBeenCalled();
    });

    it('U-PROC-07: un job con alcance de tenant vacío se rechaza', async () => {
      const job = createMockJob({
        scope: { kind: 'tenant', tenantId: '' },
      });

      await expect(processor.process(job)).rejects.toThrow('tenant');
      expect(facturaService.emitirFactura).not.toHaveBeenCalled();
    });
  });

  describe('protección contra doble emisión', () => {
    it('U-PROC-08: fallo después de enviar NO se reintenta', async () => {
      facturaService.emitirFactura.mockImplementation(fallaDespuesDeEnviar());
      const job = createMockJob();

      await expect(processor.process(job)).rejects.toThrow(UnrecoverableError);
      expect(job.data.claveEnviada).toBe(CLAVE);
    });

    it('U-PROC-09: un job ya enviado (reinicio del worker) no vuelve a emitir', async () => {
      const job = createMockJob({ claveEnviada: CLAVE });

      await expect(processor.process(job)).rejects.toThrow(UnrecoverableError);
      expect(facturaService.emitirFactura).not.toHaveBeenCalled();
    });

    it('U-PROC-10: si no puede anotar el envío, no se considera enviado', async () => {
      const job = createMockJob({ idempotencia: { clave: 'clave-123' } });
      idempotency.marcarEnvio.mockRejectedValue(new Error('BD caída'));
      facturaService.emitirFactura.mockImplementation(
        async (_dto, opciones) => {
          await opciones!.antesDeEnviar!(CLAVE);
          return {} as any;
        },
      );

      const error = await processor.process(job).catch((e) => e);

      expect(error).not.toBeInstanceOf(UnrecoverableError);
      expect(job.updateData).not.toHaveBeenCalled();
    });
  });

  describe('idempotencia', () => {
    const idempotencia = { clave: 'clave-123' };

    it('U-PROC-11: éxito → marca el envío y completa con el resultado', async () => {
      facturaService.emitirFactura.mockImplementation(
        async (_dto, opciones) => {
          await opciones!.antesDeEnviar!(CLAVE);
          return { success: true } as any;
        },
      );

      await processor.process(createMockJob({ idempotencia }));

      expect(idempotency.marcarEnvio).toHaveBeenCalledWith(
        'tenant-a',
        'clave-123',
        CLAVE,
      );
      expect(idempotency.completar).toHaveBeenCalledWith(
        'tenant-a',
        'clave-123',
        { success: true },
      );
    });

    it('U-PROC-12: fallo previo con reintentos pendientes conserva la reserva', async () => {
      facturaService.emitirFactura.mockRejectedValue(new Error('x'));

      await expect(
        processor.process(
          createMockJob({ idempotencia }, { attemptsMade: 0, attempts: 3 }),
        ),
      ).rejects.toThrow('x');
      expect(idempotency.fallar).not.toHaveBeenCalled();
    });

    it('U-PROC-13: fallo previo en el último intento libera la reserva', async () => {
      facturaService.emitirFactura.mockRejectedValue(new Error('x'));

      await expect(
        processor.process(
          createMockJob({ idempotencia }, { attemptsMade: 2, attempts: 3 }),
        ),
      ).rejects.toThrow('x');
      expect(idempotency.fallar).toHaveBeenCalledWith('tenant-a', 'clave-123');
    });

    it('U-PROC-14: fallo posterior al envío anota el estado en el primer intento', async () => {
      facturaService.emitirFactura.mockImplementation(fallaDespuesDeEnviar());

      await expect(
        processor.process(createMockJob({ idempotencia })),
      ).rejects.toThrow(UnrecoverableError);
      expect(idempotency.fallar).toHaveBeenCalledWith('tenant-a', 'clave-123');
    });

    it('U-PROC-15: si anotar el resultado falla, la emisión sigue siendo exitosa', async () => {
      facturaService.emitirFactura.mockResolvedValue({ success: true } as any);
      idempotency.completar.mockRejectedValue(new Error('BD caída'));

      await expect(
        processor.process(createMockJob({ idempotencia })),
      ).resolves.toEqual({ success: true });
    });

    it('U-PROC-16: sin clave de idempotencia no toca la tabla', async () => {
      facturaService.emitirFactura.mockImplementation(fallaDespuesDeEnviar());

      await expect(processor.process(createMockJob())).rejects.toThrow();
      expect(idempotency.marcarEnvio).not.toHaveBeenCalled();
      expect(idempotency.fallar).not.toHaveBeenCalled();
    });
  });
});
