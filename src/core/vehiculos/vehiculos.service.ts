import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { whereBusquedaPalabras } from '../../shared/util/busqueda-palabras.util';

import { PrismaService } from '../../shared/prisma/prisma.service';
import { CreateVehiculoDto } from './dto/create-vehiculo.dto';
import { UpdateVehiculoDto } from './dto/update-vehiculo.dto';
import { VehiculosPaginatedQueryDto } from './dto/vehiculos-paginated-query.dto';
import { fechaCalendarioAr } from '../../shared/util/fecha-ar.util';

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8).toUpperCase();
}

@Injectable()
export class VehiculosService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Genera y persiste un vehículo con patente placeholder (PENDIENTE-xxxxxx) cuando
   * no se conoce la patente real todavía. Único punto de creación de placeholders —
   * usado tanto por el alta manual (patente vacía) como por el import de Excel, para
   * que ambos caminos no diverjan. Reintenta ante una colisión de `@@unique([tenantId, patente])`
   * (altamente improbable, pero posible).
   */
  private async createConPatentePendiente(
    tenantId: string,
    data: Omit<Prisma.VehiculoUncheckedCreateInput, 'tenantId' | 'patente' | 'patentePendiente'>,
  ) {
    for (let intento = 0; intento < 5; intento++) {
      try {
        return await this.prisma.vehiculo.create({
          data: {
            ...data,
            tenantId,
            patente: `PENDIENTE-${randomSuffix()}`,
            patentePendiente: true,
          },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          continue; // colisión de patente placeholder — reintentar con otro sufijo
        }
        throw e;
      }
    }
    throw new ConflictException(
      'No se pudo generar una patente provisoria única. Reintentá.',
    );
  }

  findAll(tenantId: string) {
    return this.prisma.vehiculo.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findAllPaginated(tenantId: string, query: VehiculosPaginatedQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 10;
    const where: Prisma.VehiculoWhereInput = { tenantId };

    const patente = query.patente?.trim();
    if (patente) where.patente = { contains: patente, mode: 'insensitive' };

    const tipo = query.tipo?.trim();
    if (tipo) where.tipo = tipo;

    const marca = query.marca?.trim();
    if (marca) where.marca = { contains: marca, mode: 'insensitive' };

    const modelo = query.modelo?.trim();
    if (modelo) where.modelo = { contains: modelo, mode: 'insensitive' };

    const busqueda = whereBusquedaPalabras<Prisma.VehiculoWhereInput>(query.q, ['patente', 'marca', 'modelo']);
    if (busqueda.length) where.AND = busqueda;

    const filtroActivo = query.filtroActivo ?? 'todos';
    if (filtroActivo === 'activos') where.activo = true;
    else if (filtroActivo === 'inactivos') where.activo = false;

    const [total, items] = await this.prisma.$transaction([
      this.prisma.vehiculo.count({ where }),
      this.prisma.vehiculo.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    return {
      items,
      meta: {
        page,
        pageSize,
        total,
        totalPages,
        hasPrev: page > 1,
        hasNext: page < totalPages,
      },
    };
  }

  async findOne(id: string, tenantId: string) {
    const row = await this.prisma.vehiculo.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('Vehículo no encontrado');
    return row;
  }

  private async assertTransportista(tenantId: string, transportistaId?: string) {
    if (!transportistaId) return;
    const t = await this.prisma.transportista.findFirst({
      where: { id: transportistaId, tenantId, tipo: 'transportista' },
    });
    if (!t) {
      throw new BadRequestException('Transportista no pertenece al tenant');
    }
  }

  async create(tenantId: string, dto: CreateVehiculoDto) {
    await this.assertTransportista(tenantId, dto.transportistaId);
    const patente = dto.patente?.trim();
    const base = {
      tipo: dto.tipo,
      marca: dto.marca ?? null,
      modelo: dto.modelo ?? null,
      anio: dto.anio ?? null,
      kmActual: dto.kmActual ?? 0,
      nroChasis: dto.nroChasis?.trim() || null,
      poliza: dto.poliza?.trim() || null,
      vencimientoPoliza: dto.vencimientoPoliza ? new Date(dto.vencimientoPoliza) : null,
      tara: dto.tara ?? null,
      precinto: dto.precinto?.trim() || null,
      transportistaId: dto.transportistaId ?? null,
    };
    if (!patente) {
      return this.createConPatentePendiente(tenantId, base);
    }
    return this.prisma.vehiculo.create({
      data: { ...base, tenantId, patente: patente.toUpperCase(), patentePendiente: false },
    });
  }

  /**
   * Hoy (en Argentina) a medianoche UTC: la fecha de toda corrección manual de km (no se
   * permite backdatear). Misma convención que `CargaCombustible.fecha`.
   */
  private static hoyUtc(): Date {
    return fechaCalendarioAr();
  }

  /**
   * Deja la corrección en `VehiculoKmEdicion` (quién, cuándo, km anterior → nuevo). Esa fila
   * es lo que pone la corrección en la línea de tiempo de km que leen Combustible
   * (`getLimitesCronologicos`) y el odómetro de Mantenimiento.
   */
  private registrarEdicionKm(
    tx: Prisma.TransactionClient,
    tenantId: string,
    vehiculoId: string,
    kmAnterior: number,
    kmNuevo: number,
    userId: string,
  ) {
    return tx.vehiculoKmEdicion.create({
      data: { tenantId, vehiculoId, kmAnterior, kmNuevo, fecha: VehiculosService.hoyUtc(), createdBy: userId },
    });
  }

  /**
   * Corrige el kilometraje de un vehículo, con auditoría. Vive en core (no en Combustible)
   * para que esté disponible aunque el tenant no tenga ese módulo; los endpoints de
   * Combustible delegan acá. Crea la edición aunque el km no cambie (comportamiento histórico).
   */
  async editarKm(tenantId: string, vehiculoId: string, kmNuevo: number, userId: string) {
    const vehiculo = await this.findOne(vehiculoId, tenantId);
    return this.prisma.$transaction(async (tx) => {
      const edicion = await this.registrarEdicionKm(tx, tenantId, vehiculoId, vehiculo.kmActual, kmNuevo, userId);
      await tx.vehiculo.updateMany({ where: { id: vehiculoId, tenantId }, data: { kmActual: kmNuevo } });
      return edicion;
    });
  }

  /** Historial de correcciones manuales de km de un vehículo, más reciente primero. */
  getHistorialKm(tenantId: string, vehiculoId: string) {
    return this.prisma.vehiculoKmEdicion.findMany({
      where: { tenantId, vehiculoId },
      orderBy: [{ fecha: 'desc' }, { createdAt: 'desc' }],
    });
  }

  /**
   * Si `dto.kmActual` cambia el km, se registra como corrección manual (misma transacción).
   * Si viene igual o no viene, no se registra nada — así una reimportación del mismo Excel
   * no ensucia la línea de tiempo.
   */
  async update(id: string, tenantId: string, dto: UpdateVehiculoDto, userId: string) {
    const actual = await this.findOne(id, tenantId);
    if (dto.transportistaId !== undefined) {
      await this.assertTransportista(tenantId, dto.transportistaId ?? undefined);
    }
    const cambiaKm = dto.kmActual !== undefined && dto.kmActual !== actual.kmActual;
    try {
      return await this.prisma.$transaction(async (tx) => {
        if (cambiaKm) {
          await this.registrarEdicionKm(tx, tenantId, id, actual.kmActual, dto.kmActual as number, userId);
        }
        return this.updateCampos(tx, id, tenantId, dto);
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Ya existe un vehículo con esa patente en esta empresa.');
      }
      throw e;
    }
  }

  private async updateCampos(
    tx: Prisma.TransactionClient,
    id: string,
    tenantId: string,
    dto: UpdateVehiculoDto,
  ) {
    const { count } = await tx.vehiculo.updateMany({
      where: { id, tenantId },
      data: {
        patente: dto.patente ? dto.patente.toUpperCase() : undefined,
        // Si se carga una patente real, deja de estar pendiente.
        patentePendiente: dto.patente ? false : undefined,
        tipo: dto.tipo,
        marca: dto.marca,
        modelo: dto.modelo,
        anio: dto.anio,
        kmActual: dto.kmActual,
        nroChasis:
          dto.nroChasis !== undefined ? (dto.nroChasis?.trim() || null) : undefined,
        poliza: dto.poliza !== undefined ? (dto.poliza?.trim() || null) : undefined,
        vencimientoPoliza:
          dto.vencimientoPoliza !== undefined
            ? dto.vencimientoPoliza
              ? new Date(dto.vencimientoPoliza)
              : null
            : undefined,
        tara: dto.tara !== undefined ? dto.tara : undefined,
        precinto:
          dto.precinto !== undefined ? (dto.precinto?.trim() || null) : undefined,
        transportistaId:
          dto.transportistaId === undefined ? undefined : dto.transportistaId,
        activo: dto.activo,
      },
    });
    if (count === 0) throw new NotFoundException('Vehículo no encontrado');
    return tx.vehiculo.findFirstOrThrow({ where: { id, tenantId } });
  }

  async remove(id: string, tenantId: string) {
    await this.findOne(id, tenantId);
    try {
      return await this.prisma.vehiculo.delete({ where: { id } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new ConflictException(
          'No se puede eliminar el vehículo porque tiene registros asociados (cargas de combustible, viajes u otros).',
        );
      }
      throw e;
    }
  }
}
