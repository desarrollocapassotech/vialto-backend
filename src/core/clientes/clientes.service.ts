import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { whereBusquedaPalabras } from '../../shared/util/busqueda-palabras.util';
import { PrismaService } from '../../shared/prisma/prisma.service';
import { CreateClienteDto } from './dto/create-cliente.dto';
import { UpdateClienteDto } from './dto/update-cliente.dto';
import { ClientesPaginatedQueryDto } from './dto/clientes-paginated-query.dto';
import { validarIdFiscal } from '../../shared/util/validar-id-fiscal';
import { normalizarIdFiscal } from '../../shared/util/documento-unico.util';

@Injectable()
export class ClientesService {
  constructor(private readonly prisma: PrismaService) {}

  findAll(tenantId: string) {
    return this.prisma.cliente.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'desc' },
    });
  }

  async findAllPaginated(tenantId: string, query: ClientesPaginatedQueryDto) {
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 10;
    const where: Prisma.ClienteWhereInput = { tenantId };

    const nombre = query.nombre?.trim();
    if (nombre) where.nombre = { contains: nombre, mode: 'insensitive' };

    const idFiscal = normalizarIdFiscal(query.idFiscal);
    if (idFiscal) where.idFiscal = { contains: idFiscal, mode: 'insensitive' };

    const pais = query.pais?.trim();
    if (pais) where.pais = { equals: pais, mode: 'insensitive' };

    const busqueda = whereBusquedaPalabras<Prisma.ClienteWhereInput>(query.q, ['nombre', 'idFiscal', 'email', 'telefono']);
    if (busqueda.length) where.AND = busqueda;

    const [total, items] = await this.prisma.$transaction([
      this.prisma.cliente.count({ where }),
      this.prisma.cliente.findMany({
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
    const row = await this.prisma.cliente.findFirst({
      where: { id, tenantId },
    });
    if (!row) throw new NotFoundException('Cliente no encontrado');
    return row;
  }

  private assertClienteRequiredFields(
    data: {
      nombre: string;
      idFiscal?: string | null;
      pais?: string | null;
    },
    confirmarSinDatosFiscales?: boolean,
  ) {
    if (!data.nombre?.trim()) {
      throw new BadRequestException('El nombre es obligatorio');
    }
    // ID Fiscal y país son recomendados (los necesita Facturación más
    // adelante), no obligatorios — si faltan, hace falta que el usuario lo
    // confirme explícitamente antes de guardar.
    if ((!data.idFiscal?.trim() || !data.pais?.trim()) && !confirmarSinDatosFiscales) {
      throw new BadRequestException(
        'Falta el ID Fiscal y/o el país — confirmá que querés guardar igual sin esos datos.',
      );
    }
  }

  private async assertIdFiscalDisponible(
    tenantId: string,
    idFiscal: string | null,
    excludeId?: string,
  ) {
    if (!idFiscal) return;
    const existente = await this.prisma.cliente.findFirst({
      where: { tenantId, idFiscal, ...(excludeId ? { id: { not: excludeId } } : {}) },
      select: { id: true, nombre: true },
    });
    if (existente) {
      throw new ConflictException(
        `Ya existe un cliente con ese ID Fiscal: ${existente.nombre}`,
      );
    }
  }

  async create(tenantId: string, dto: CreateClienteDto) {
    this.assertClienteRequiredFields(dto, dto.confirmarSinDatosFiscales);
    const pais = dto.pais?.trim() || null;
    validarIdFiscal(pais, dto.idFiscal?.trim() || null);
    const idFiscal = normalizarIdFiscal(dto.idFiscal);
    await this.assertIdFiscalDisponible(tenantId, idFiscal);
    try {
      return await this.prisma.cliente.create({
        data: {
          tenantId,
          nombre: dto.nombre.trim(),
          idFiscal,
          pais,
          email: dto.email?.trim() || null,
          telefono: dto.telefono?.trim() || null,
          direccion: dto.direccion?.trim() || null,
          condicionIva: pais === 'AR' ? (dto.condicionIva ?? null) : null,
          condicionTributaria: pais !== 'AR' ? (dto.condicionTributaria ?? null) : null,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Ya existe un cliente con ese ID Fiscal');
      }
      throw e;
    }
  }

  async update(id: string, tenantId: string, dto: UpdateClienteDto) {
    const current = await this.findOne(id, tenantId);
    const paisEfectivo =
      dto.pais !== undefined ? dto.pais.trim() : (current.pais ?? '');
    const idFiscalEfectivo =
      dto.idFiscal !== undefined ? dto.idFiscal.trim() : (current.idFiscal ?? '');
    const next = {
      nombre: dto.nombre !== undefined ? dto.nombre.trim() : current.nombre,
      idFiscal: idFiscalEfectivo || null,
      pais: paisEfectivo || null,
      email: dto.email !== undefined ? dto.email?.trim() || null : current.email,
      telefono: dto.telefono !== undefined ? dto.telefono?.trim() || null : current.telefono,
      direccion:
        dto.direccion !== undefined ? dto.direccion?.trim() || null : current.direccion,
    };
    this.assertClienteRequiredFields(next, dto.confirmarSinDatosFiscales);
    validarIdFiscal(next.pais, next.idFiscal);
    next.idFiscal = normalizarIdFiscal(next.idFiscal);
    await this.assertIdFiscalDisponible(tenantId, next.idFiscal, id);
    try {
      return await this.prisma.cliente.update({
        where: { id },
        data: {
          nombre: next.nombre,
          idFiscal: next.idFiscal,
          pais: next.pais,
          email: next.email,
          telefono: next.telefono,
          direccion: next.direccion,
          condicionIva: next.pais === 'AR' ? dto.condicionIva : null,
          condicionTributaria: next.pais !== 'AR' ? dto.condicionTributaria : null,
        },
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
        throw new ConflictException('Ya existe un cliente con ese ID Fiscal');
      }
      throw e;
    }
  }

  async remove(id: string, tenantId: string) {
    await this.findOne(id, tenantId);
    return this.prisma.cliente.delete({ where: { id } });
  }
}
