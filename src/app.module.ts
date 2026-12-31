import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { PrismaModule } from './shared/prisma/prisma.module';
import { AuthModule } from './core/auth/auth.module';
import { VialtoSharedModule } from './shared/vialto-shared.module';
import { TenantsModule } from './core/tenants/tenants.module';
import { UsersModule } from './core/users/users.module';
import { BillingModule } from './core/billing/billing.module';
import { ClientesModule } from './core/clientes/clientes.module';
import { TransportistasModule } from './core/transportistas/transportistas.module';
import { ChoferesModule } from './core/choferes/choferes.module';
import { DestinatariosModule } from './core/destinatarios/destinatarios.module';
import { DireccionesEntregaModule } from './core/direcciones-entrega/direcciones-entrega.module';
import { ChoferAuthModule } from './core/chofer-auth/chofer-auth.module';
import { VehiculosModule } from './core/vehiculos/vehiculos.module';
import { ViajesModule } from './modules/viajes/viajes.module';
import { FacturacionModule } from './modules/facturacion/facturacion.module';
import { CuentaCorrienteModule } from './modules/cuenta-corriente/cuenta-corriente.module';
import { StockModule } from './modules/stock/stock.module';
import { CombustibleModule } from './modules/combustible/combustible.module';
import { MantenimientoModule } from './modules/mantenimiento/mantenimiento.module';
import { ImportacionesModule } from './modules/importaciones/importaciones.module';
import { DashboardModule } from './modules/dashboard/dashboard.module';
import { IntegracionArcaModule } from './modules/liquidaciones-arca/liquidaciones-arca.module';
import { HealthController } from './health.controller';
import { PlatformModule } from './core/platform/platform.module';
import { TenantFieldConfigModule } from './core/tenant-field-config/tenant-field-config.module';
import { PaisesModule } from './core/paises/paises.module';
import { PadronModule } from './core/padron/padron.module';
import { OdometroModule } from './core/odometro/odometro.module';
import { NotificacionesModule } from './modules/notificaciones/notificaciones.module';
import { LeadsModule } from './core/leads/leads.module';
import { AutoservicioModule } from './core/autoservicio/autoservicio.module';
import { PanelResumenModule } from './core/panel-resumen/panel-resumen.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    VialtoSharedModule,
    TenantsModule,
    UsersModule,
    BillingModule,
    ClientesModule,
    TransportistasModule,
    ChoferesModule,
    DestinatariosModule,
    DireccionesEntregaModule,
    ChoferAuthModule,
    VehiculosModule,
    ViajesModule,
    FacturacionModule,
    CuentaCorrienteModule,
    StockModule,
    CombustibleModule,
    MantenimientoModule,
    ImportacionesModule,
    DashboardModule,
    IntegracionArcaModule,
    PlatformModule,
    TenantFieldConfigModule,
    PaisesModule,
    PadronModule,
    OdometroModule,
    NotificacionesModule,
    LeadsModule,
    AutoservicioModule,
    PanelResumenModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
