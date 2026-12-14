import {
  BadRequestException,
  Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors,
} from '@nestjs/common';
import type { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { FacturacionService } from './facturacion.service';
import { FacturaPdfService } from '../liquidaciones-arca/factura-pdf.service';
import { AnularFacturaDto } from '../liquidaciones-arca/dto/anular-factura.dto';
import { contentDispositionAdjunto } from '../../shared/util/nombre-archivo-comprobante.util';
import { CreateFacturaDto } from './dto/create-factura.dto';
import { UpdateFacturaDto } from './dto/update-factura.dto';
import { CreatePagoDto } from './dto/create-pago.dto';
import { FacturasPaginatedQueryDto } from './dto/facturas-paginated-query.dto';
import { ClerkAuthGuard } from '../../core/auth/clerk-auth.guard';
import { RolesGuard } from '../../core/auth/roles.guard';
import { Roles } from '../../core/auth/roles.decorator';
import { CurrentAuth } from '../../core/auth/current-auth.decorator';
import { AuthPayload } from '../../core/auth/clerk-auth.guard';
import { TenantGuard } from '../../shared/guards/tenant.guard';
import { ModuleGuard } from '../../shared/guards/module.guard';
import { RequireModule } from '../../shared/decorators/require-module.decorator';
import { assertTenantId } from '../../shared/util/assert-tenant';

@ApiTags('Módulo: Facturación')
@ApiBearerAuth('clerk-jwt')
@Controller('facturacion')
@UseGuards(ClerkAuthGuard, TenantGuard, RolesGuard, ModuleGuard)
@RequireModule('facturacion', 'emision-facturas-arca')
export class FacturacionController {
  constructor(
    private readonly service: FacturacionService,
    private readonly facturaPdfService: FacturaPdfService,
  ) {}

  @ApiOperation({ summary: 'Listar facturas (opcionalmente filtrar por cliente)' })
  @Get('facturas')
  @Roles('admin', 'member', 'superadmin')
  listFacturas(
    @CurrentAuth() auth: AuthPayload,
    @Query('clienteId') clienteId?: string,
  ) {
    assertTenantId(auth.tenantId);
    return this.service.listFacturas(auth.tenantId, clienteId);
  }

  @ApiOperation({ summary: 'Listar facturas paginado con filtros' })
  @Get('facturas/paginated')
  @Roles('admin', 'member', 'superadmin')
  findAllPaginated(
    @CurrentAuth() auth: AuthPayload,
    @Query() query: FacturasPaginatedQueryDto,
  ) {
    assertTenantId(auth.tenantId);
    return this.service.findAllPaginated(auth.tenantId, query);
  }

  @ApiOperation({ summary: 'Conteos para los filtros rápidos (sin cobrar / vencidas)' })
  @Get('facturas/resumen-cobro')
  @Roles('admin', 'member', 'superadmin')
  resumenCobro(@CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.resumenCobro(auth.tenantId);
  }

  @ApiOperation({ summary: 'Libro IVA Ventas del rango (comprobantes con IVA por alícuota)' })
  @Get('libro-iva/ventas')
  @Roles('admin', 'member', 'superadmin')
  libroIvaVentas(
    @CurrentAuth() auth: AuthPayload,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.service.libroIvaVentas(this.resolveTenantId(auth, tenantId), desde, hasta);
  }

  @ApiOperation({ summary: 'Libro IVA Ventas en TXT del Libro IVA Digital (RG 4597)' })
  @Get('libro-iva/ventas/txt')
  @Roles('admin', 'member', 'superadmin')
  libroIvaVentasTxt(
    @CurrentAuth() auth: AuthPayload,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
    @Query('tenantId') tenantId?: string,
  ) {
    return this.service.libroIvaVentasTxt(this.resolveTenantId(auth, tenantId), desde, hasta);
  }

  /** Override de empresa solo para superadmin (pantallas embebidas); el resto usa el token. */
  private resolveTenantId(auth: AuthPayload, override?: string): string {
    const tenantId = auth.role === 'superadmin' && override ? override : auth.tenantId;
    assertTenantId(tenantId);
    return tenantId;
  }

  @ApiOperation({ summary: 'Obtener factura por ID' })
  @Get('facturas/:id')
  @Roles('admin', 'member', 'superadmin')
  getFactura(@Param('id') id: string, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.findFactura(id, auth.tenantId);
  }

  @ApiOperation({ summary: 'Siguiente número de comprobante interno (vista previa de "Comprobante interno")' })
  @Get('numero-interno')
  @Roles('admin', 'member', 'superadmin')
  numeroInterno(@CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.siguienteNumeroInterno(auth.tenantId);
  }

  @ApiOperation({ summary: 'Crear factura' })
  @Post('facturas')
  @Roles('admin', 'superadmin')
  createFactura(@Body() dto: CreateFacturaDto, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.createFactura(auth.tenantId, dto);
  }

  @ApiOperation({ summary: 'Actualizar factura (estado, vencimiento)' })
  @Patch('facturas/:id')
  @Roles('admin', 'superadmin')
  async updateFactura(
    @Param('id') id: string,
    @Body() dto: UpdateFacturaDto,
    @CurrentAuth() auth: AuthPayload,
  ) {
    assertTenantId(auth.tenantId);
    await this.service.assertFacturaEditable(id, auth.tenantId);
    return this.service.updateFactura(id, auth.tenantId, dto);
  }

  @ApiOperation({ summary: 'Eliminar factura' })
  @Delete('facturas/:id')
  @Roles('admin', 'superadmin')
  removeFactura(@Param('id') id: string, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.removeFactura(id, auth.tenantId);
  }

  @ApiOperation({ summary: 'Anular factura sin ARCA generando Nota de Crédito interna' })
  @Post('facturas/:id/anular')
  @HttpCode(HttpStatus.OK)
  @Roles('admin', 'superadmin')
  anularFactura(
    @Param('id') id: string,
    @Body() dto: AnularFacturaDto,
    @CurrentAuth() auth: AuthPayload,
  ) {
    assertTenantId(auth.tenantId);
    return this.service.anularFacturaSinArca(auth.tenantId, id, auth.userId, dto);
  }

  @ApiOperation({ summary: 'Descargar PDF de Nota de Crédito de anulación' })
  @Get('facturas/:id/pdf-anulacion')
  @Roles('admin', 'member', 'superadmin')
  async getFacturaPdfAnulacion(
    @Param('id') id: string,
    @CurrentAuth() auth: AuthPayload,
    @Res() res: Response,
  ) {
    assertTenantId(auth.tenantId);
    const { buffer, filename } = await this.facturaPdfService.generateNotaCredito(
      auth.tenantId,
      id,
    );
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': contentDispositionAdjunto(filename),
      'Content-Length': String(buffer.length),
    });
    res.end(buffer);
  }

  @ApiOperation({
    summary:
      'Marcar factura como cobrada: registra un pago por el saldo pendiente y actualiza los viajes vinculados',
  })
  @Post('facturas/:id/marcar-cobrada')
  @Roles('admin', 'superadmin')
  marcarComoCobrada(@Param('id') id: string, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.marcarComoCobrada(auth.tenantId, id);
  }

  @ApiOperation({ summary: 'Listar pagos (opcionalmente filtrar por factura)' })
  @Get('pagos')
  @Roles('admin', 'member', 'superadmin')
  listPagos(
    @CurrentAuth() auth: AuthPayload,
    @Query('facturaId') facturaId?: string,
  ) {
    assertTenantId(auth.tenantId);
    return this.service.listPagos(auth.tenantId, facturaId);
  }

  @ApiOperation({ summary: 'Registrar pago sobre una factura' })
  @Post('pagos')
  @Roles('admin', 'superadmin')
  createPago(@Body() dto: CreatePagoDto, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.createPago(auth.tenantId, dto);
  }

  @ApiOperation({ summary: 'Eliminar pago' })
  @Delete('pagos/:id')
  @Roles('admin', 'superadmin')
  removePago(@Param('id') id: string, @CurrentAuth() auth: AuthPayload) {
    assertTenantId(auth.tenantId);
    return this.service.removePago(id, auth.tenantId);
  }

  @ApiOperation({ summary: 'Subir comprobante adjunto (PDF o imagen) a Cloudinary' })
  @Post('upload-comprobante')
  @Roles('admin', 'member', 'superadmin')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 10 * 1024 * 1024 },
    }),
  )
  uploadComprobante(
    @UploadedFile() file: Express.Multer.File,
    @CurrentAuth() auth: AuthPayload,
  ) {
    assertTenantId(auth.tenantId);
    if (!file) throw new BadRequestException('Se requiere un archivo.');
    return this.service.uploadComprobante(auth.tenantId, file);
  }
}
