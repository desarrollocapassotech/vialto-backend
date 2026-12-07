import { Injectable, Logger } from "@nestjs/common";
import { Cron } from "@nestjs/schedule";
import { PrismaService } from "../../shared/prisma/prisma.service";
import { TenantFieldConfigService } from "../../core/tenant-field-config/tenant-field-config.service";
import { evaluarValorizacionViaje } from "./viaje-valorizacion.util";

@Injectable()
export class ViajesAutoEstadoService {
  private readonly logger = new Logger(ViajesAutoEstadoService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantFieldConfig: TenantFieldConfigService,
  ) {}

  /**
   * Actualiza `etapa` según fechas de carga/descarga y la configuración de valorización
   * de cada empresa (`valorizacion` en TenantFieldConfig):
   * - `pendiente -> en_curso` cuando llegó `fechaCarga` o `fechaDescarga`.
   * - Auto-finalización (solo si `etapaManual = false`):
   *   - Sin "mostrar valorizado": cuando llegó `fechaDescarga`, tenga o no montos.
   *   - Con "mostrar valorizado": cuando está valorizado y llegó `fechaDescarga`
   *     (o `fechaCarga` si no tiene fecha de descarga).
   *
   * Si se pasa `tenantId`, solo actualiza ese tenant (lazy update al listar).
   * Sin `tenantId`, actualiza todos los tenants con candidatos (cron nocturno).
   */
  async actualizarEstadosPorFecha(tenantId?: string): Promise<void> {
    const ahora = new Date();
    const base = tenantId ? { tenantId } : {};

    const enCurso = await this.prisma.viaje.updateMany({
      where: {
        ...base,
        etapa: "pendiente",
        OR: [{ fechaCarga: { lte: ahora } }, { fechaDescarga: { lte: ahora } }],
      },
      data: { etapa: "en_curso" },
    });

    if (enCurso.count > 0) {
      this.logger.log(
        `Auto-etapa${tenantId ? ` [${tenantId}]` : ""}: ${enCurso.count} → en_curso`,
      );
    }

    if (tenantId) {
      await this.autoFinalizarTenant(tenantId, ahora);
      return;
    }

    const tenantsConCandidatos = await this.prisma.viaje.findMany({
      where: {
        etapa: { in: ["pendiente", "en_curso"] },
        etapaManual: false,
        OR: [
          { fechaDescarga: { lte: ahora } },
          { fechaDescarga: null, fechaCarga: { lte: ahora } },
        ],
      },
      distinct: ["tenantId"],
      select: { tenantId: true },
    });

    for (const row of tenantsConCandidatos) {
      await this.autoFinalizarTenant(row.tenantId, ahora);
    }
  }

  private async autoFinalizarTenant(
    tenantId: string,
    ahora: Date,
  ): Promise<void> {
    const mostrarValorizado = await this.tenantFieldConfig.isCampoVisible(
      tenantId,
      "viajes",
      "detalle_viaje",
      "valorizacion",
    );

    if (!mostrarValorizado) {
      const finalizados = await this.prisma.viaje.updateMany({
        where: {
          tenantId,
          etapa: { in: ["pendiente", "en_curso"] },
          etapaManual: false,
          fechaDescarga: { lte: ahora },
        },
        data: { etapa: "finalizado", fechaFinalizado: ahora },
      });
      if (finalizados.count > 0) {
        this.logger.log(
          `Auto-etapa [${tenantId}]: ${finalizados.count} → finalizado`,
        );
      }
      return;
    }

    const candidatos = await this.prisma.viaje.findMany({
      where: {
        tenantId,
        etapa: { in: ["pendiente", "en_curso"] },
        etapaManual: false,
        OR: [
          { fechaDescarga: { lte: ahora } },
          { fechaDescarga: null, fechaCarga: { lte: ahora } },
        ],
      },
      select: {
        id: true,
        monto: true,
        cantidadFactura: true,
        precioUnitarioFactura: true,
        facturaId: true,
        facturacionEstado: true,
        transportistaId: true,
        transportistaEfectivoId: true,
        precioTransportistaExterno: true,
        cantidadTransportista: true,
        precioUnitarioTransportista: true,
        liquidacionEstado: true,
        clientesViaje: {
          where: { tenantId },
          select: {
            monto: true,
            cantidad: true,
            precioUnitario: true,
            facturaId: true,
            facturacionEstado: true,
          },
        },
      },
    });

    if (candidatos.length === 0) return;

    const idsAFinalizar = candidatos
      .filter((v) => evaluarValorizacionViaje(v).valorizado)
      .map((v) => v.id);

    if (idsAFinalizar.length === 0) return;

    const finalizados = await this.prisma.viaje.updateMany({
      where: {
        tenantId,
        id: { in: idsAFinalizar },
        etapa: { in: ["pendiente", "en_curso"] },
        etapaManual: false,
      },
      data: { etapa: "finalizado", fechaFinalizado: ahora },
    });

    if (finalizados.count > 0) {
      this.logger.log(
        `Auto-etapa [${tenantId}]: ${finalizados.count} → finalizado (valorizado)`,
      );
    }
  }

  /** Cron diario a medianoche (hora Argentina, UTC-3). */
  @Cron("0 3 * * *", { timeZone: "America/Argentina/Buenos_Aires" })
  async cronNocturno(): Promise<void> {
    this.logger.log("Ejecutando cron de auto-etapa de viajes...");
    await this.actualizarEstadosPorFecha();
  }
}
