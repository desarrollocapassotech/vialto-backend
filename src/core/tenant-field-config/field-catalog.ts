export type CampoCatalogo = {
  campo: string;
  label: string;
  obligatorioSistema: boolean;
  /** Visibilidad por defecto para un tenant sin override guardado. Si se omite, true (comportamiento histórico: visible salvo que se oculte explícitamente). Usar `false` para features opt-in que solo algunos tenants necesitan. */
  defaultVisible?: boolean;
};

export type FormularioCatalogo = {
  label: string;
  campos: CampoCatalogo[];
};

export type ModuloCatalogo = {
  label: string;
  formularios: Record<string, FormularioCatalogo>;
};

const CAMPOS_DATOS_REMITO: CampoCatalogo[] = [
  { campo: "numeroContenedor", label: "N° de contenedor (remito)", obligatorioSistema: false, defaultVisible: false },
  { campo: "despacho", label: "Despacho (remito)", obligatorioSistema: false, defaultVisible: false },
  { campo: "numeroRemito", label: "N° de remito", obligatorioSistema: false, defaultVisible: false },
  { campo: "remitoFisico", label: "Remito físico", obligatorioSistema: false, defaultVisible: false },
  { campo: "escaneado", label: "Remito escaneado", obligatorioSistema: false, defaultVisible: false },
];

export const FIELD_CATALOG: Record<string, ModuloCatalogo> = {
  viajes: {
    label: "Viajes",
    formularios: {
      alta_viaje: {
        label: "Alta de viaje",
        campos: [
          { campo: "estado", label: "Estado", obligatorioSistema: true },
          { campo: "clienteId", label: "Cliente", obligatorioSistema: true },
          { campo: "monto", label: "Monto a facturar", obligatorioSistema: true },
          { campo: "origen", label: "Origen", obligatorioSistema: true },
          { campo: "destinosRows", label: "Destinos", obligatorioSistema: true },
          { campo: "transportistaId", label: "Transporte / Porteador", obligatorioSistema: true },
          { campo: "precioTransportistaExterno", label: "Precio transporte", obligatorioSistema: true },
          { campo: "realizaFlete", label: "¿Realiza el flete?", obligatorioSistema: true },
          { campo: "transportistaEfectivoId", label: "Transportista que realiza el flete", obligatorioSistema: true },
          { campo: "choferId", label: "Chofer (flota propia)", obligatorioSistema: false },
          { campo: "choferExternoId", label: "Chofer (externo)", obligatorioSistema: false },
          { campo: "vehiculosRows", label: "Vehículos", obligatorioSistema: false },
          { campo: "fechaCarga", label: "Fecha de carga", obligatorioSistema: true },
          { campo: "fechaDescarga", label: "Fecha de descarga", obligatorioSistema: true },
          { campo: "productoItems", label: "Productos", obligatorioSistema: false },
          { campo: "unidadCarga", label: "Unidad de carga (presentación)", obligatorioSistema: false, defaultVisible: false },
          { campo: "pesoCarga", label: "Peso de carga (toneladas)", obligatorioSistema: false, defaultVisible: false },
          { campo: "detalleCarga", label: "Detalle de la mercadería", obligatorioSistema: false },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
          { campo: "kmRecorridos", label: "Km recorridos", obligatorioSistema: false },
          { campo: "litrosConsumidos", label: "Litros consumidos", obligatorioSistema: false },
          { campo: "gananciaBrutaManual", label: "Ganancia bruta manual", obligatorioSistema: false },
          { campo: "otrosGastos", label: "Otros gastos", obligatorioSistema: false },
          { campo: "pagosTransportista", label: "Pagos al transportista", obligatorioSistema: false },
          { campo: "desgloseMontos", label: "Desglose de montos (Cantidad × Precio)", obligatorioSistema: false },
          { campo: "precioTransportistaIvaIncluidoPct", label: "% IVA transportista (pago en efectivo)", obligatorioSistema: false },
          { campo: "etapa", label: "Seguimiento de viaje", obligatorioSistema: false },
          { campo: "facturacionEstado", label: "Seguimiento de facturación", obligatorioSistema: false },
          { campo: "liquidacionEstado", label: "Seguimiento de liquidación", obligatorioSistema: false },
          // Solo el indicador visual (icono $) en la grilla y el detalle: ocultarlo no
          // cambia las reglas de valorización (finalizar/facturar/liquidar/cuenta corriente).
          { campo: "valorizacion", label: "Seguimiento de valorización", obligatorioSistema: false, defaultVisible: false },
          ...CAMPOS_DATOS_REMITO,
        ],
      },
      edicion_viaje: {
        label: "Edición de viaje",
        campos: [
          { campo: "estado", label: "Estado", obligatorioSistema: true },
          { campo: "clienteId", label: "Cliente", obligatorioSistema: true },
          { campo: "monto", label: "Monto a facturar", obligatorioSistema: true },
          { campo: "origen", label: "Origen", obligatorioSistema: true },
          { campo: "destinosRows", label: "Destinos", obligatorioSistema: true },
          { campo: "transportistaId", label: "Transporte / Porteador", obligatorioSistema: true },
          { campo: "precioTransportistaExterno", label: "Precio transporte", obligatorioSistema: true },
          { campo: "realizaFlete", label: "¿Realiza el flete?", obligatorioSistema: true },
          { campo: "transportistaEfectivoId", label: "Transportista que realiza el flete", obligatorioSistema: true },
          { campo: "choferId", label: "Chofer (flota propia)", obligatorioSistema: false },
          { campo: "choferExternoId", label: "Chofer (externo)", obligatorioSistema: false },
          { campo: "vehiculosRows", label: "Vehículos", obligatorioSistema: false },
          { campo: "fechaCarga", label: "Fecha de carga", obligatorioSistema: true },
          { campo: "fechaDescarga", label: "Fecha de descarga", obligatorioSistema: true },
          { campo: "productoItems", label: "Productos", obligatorioSistema: false },
          { campo: "unidadCarga", label: "Unidad de carga (presentación)", obligatorioSistema: false, defaultVisible: false },
          { campo: "pesoCarga", label: "Peso de carga (toneladas)", obligatorioSistema: false, defaultVisible: false },
          { campo: "detalleCarga", label: "Detalle de la mercadería", obligatorioSistema: false },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
          { campo: "kmRecorridos", label: "Km recorridos", obligatorioSistema: false },
          { campo: "litrosConsumidos", label: "Litros consumidos", obligatorioSistema: false },
          { campo: "gananciaBrutaManual", label: "Ganancia bruta manual", obligatorioSistema: false },
          { campo: "otrosGastos", label: "Otros gastos", obligatorioSistema: false },
          { campo: "pagosTransportista", label: "Pagos al transportista", obligatorioSistema: false },
          { campo: "desgloseMontos", label: "Desglose de montos (Cantidad × Precio)", obligatorioSistema: false },
          { campo: "precioTransportistaIvaIncluidoPct", label: "% IVA transportista (pago en efectivo)", obligatorioSistema: false },
          { campo: "etapa", label: "Seguimiento de viaje", obligatorioSistema: false },
          { campo: "facturacionEstado", label: "Seguimiento de facturación", obligatorioSistema: false },
          { campo: "liquidacionEstado", label: "Seguimiento de liquidación", obligatorioSistema: false },
          { campo: "valorizacion", label: "Seguimiento de valorización", obligatorioSistema: false, defaultVisible: false },
          ...CAMPOS_DATOS_REMITO,
        ],
      },
      detalle_viaje: {
        label: "Detalle de viaje",
        campos: [
          { campo: "clienteId", label: "Cliente", obligatorioSistema: true },
          { campo: "transportistaId", label: "Transportista", obligatorioSistema: false },
          { campo: "choferId", label: "Chofer", obligatorioSistema: false },
          { campo: "origen", label: "Ruta (origen/destinos)", obligatorioSistema: true },
          { campo: "fechaCarga", label: "Fecha de carga", obligatorioSistema: false },
          { campo: "fechaDescarga", label: "Fecha de descarga", obligatorioSistema: false },
          { campo: "vehiculosRows", label: "Vehículos", obligatorioSistema: false },
          { campo: "productoItems", label: "Productos", obligatorioSistema: false },
          { campo: "unidadCarga", label: "Unidad de carga (presentación)", obligatorioSistema: false, defaultVisible: false },
          { campo: "pesoCarga", label: "Peso de carga (toneladas)", obligatorioSistema: false, defaultVisible: false },
          { campo: "monto", label: "Monto cliente", obligatorioSistema: false },
          { campo: "precioTransportistaExterno", label: "Precio transportista", obligatorioSistema: false },
          { campo: "kmRecorridos", label: "Km recorridos", obligatorioSistema: false },
          { campo: "litrosConsumidos", label: "Litros consumidos", obligatorioSistema: false },
          { campo: "detalleCarga", label: "Detalle de la mercadería", obligatorioSistema: false },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
          { campo: "otrosGastos", label: "Gastos adicionales", obligatorioSistema: false },
          { campo: "adjuntos", label: "Documentos adjuntos", obligatorioSistema: false },
          { campo: "pagosTransportista", label: "Pagos al transportista", obligatorioSistema: false },
          { campo: "desgloseMontos", label: "Desglose de montos (Cantidad × Precio)", obligatorioSistema: false },
          { campo: "precioTransportistaIvaIncluidoPct", label: "% IVA transportista (pago en efectivo)", obligatorioSistema: false },
          { campo: "etapa", label: "Seguimiento de viaje", obligatorioSistema: false },
          { campo: "facturacionEstado", label: "Seguimiento de facturación", obligatorioSistema: false },
          { campo: "liquidacionEstado", label: "Seguimiento de liquidación", obligatorioSistema: false },
          { campo: "valorizacion", label: "Seguimiento de valorización", obligatorioSistema: false, defaultVisible: false },
          ...CAMPOS_DATOS_REMITO,
        ],
      },
    },
  },
  stock: {
    label: "Stock",
    formularios: {
      alta_ingreso: {
        label: "Alta de ingreso",
        campos: [
          { campo: "clienteId", label: "Cliente/Empresa", obligatorioSistema: true },
          { campo: "depositoId", label: "Depósito", obligatorioSistema: true },
          { campo: "fechaMov", label: "Fecha del movimiento", obligatorioSistema: true },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
          { campo: "numeroRemitoProveedor", label: "Número de remito del proveedor", obligatorioSistema: false },
          { campo: "fotoFiles", label: "Fotos del ingreso", obligatorioSistema: false },
          { campo: "rows", label: "Líneas de productos", obligatorioSistema: true },
        ],
      },
      alta_egreso: {
        label: "Alta de egreso",
        campos: [
          { campo: "clienteId", label: "Cliente/Empresa", obligatorioSistema: true },
          { campo: "depositoId", label: "Depósito", obligatorioSistema: true },
          { campo: "fechaMov", label: "Fecha del movimiento", obligatorioSistema: true },
          { campo: "choferId", label: "Chofer / entregado por", obligatorioSistema: false },
          { campo: "destinatarioId", label: "Destinatario", obligatorioSistema: false },
          { campo: "direccionEntregaId", label: "Dirección de entrega", obligatorioSistema: false },
          { campo: "documentoExterno", label: "Documento externo (pedido/nota de despacho)", obligatorioSistema: true },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
          { campo: "rows", label: "Líneas de productos", obligatorioSistema: true },
        ],
      },
      division_bultos: {
        label: "División de bultos",
        campos: [
          { campo: "clienteId", label: "Cliente/Empresa", obligatorioSistema: true },
          { campo: "depositoId", label: "Depósito", obligatorioSistema: true },
          { campo: "productoId", label: "Producto", obligatorioSistema: true },
          { campo: "presentacionId", label: "Presentación", obligatorioSistema: true },
          { campo: "lote", label: "Lote", obligatorioSistema: true },
          { campo: "bultos", label: "Cantidad de bultos a dividir", obligatorioSistema: true },
          { campo: "fechaMov", label: "Fecha del movimiento", obligatorioSistema: true },
          { campo: "observaciones", label: "Observaciones", obligatorioSistema: false },
        ],
      },
    },
  },
  clientes: {
    label: "Clientes",
    formularios: {
      alta_cliente: {
        label: "Alta de cliente",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "direccion", label: "Dirección", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
        ]
      },
      edicion_cliente: {
        label: "Edición de cliente",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "direccion", label: "Dirección", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
        ]
      },
      detalle_cliente: {
        label: "Detalle de cliente",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "direccion", label: "Dirección", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
        ]
      }
    }
  },
  transportistas: {
    label: "Transportistas",
    formularios: {
      alta_transportista: {
        label: "Alta de transportista",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "domicilio", label: "Domicilio", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
          { campo: "paut", label: "PAUT", obligatorioSistema: false },
          { campo: "permisoInternacional", label: "Permiso Internacional", obligatorioSistema: false },
          { campo: "fechaVencimientoPermiso", label: "Vto. Permiso Internacional", obligatorioSistema: false },
        ]
      },
      edicion_transportista: {
        label: "Edición de transportista",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "domicilio", label: "Domicilio", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
          { campo: "paut", label: "PAUT", obligatorioSistema: false },
          { campo: "permisoInternacional", label: "Permiso Internacional", obligatorioSistema: false },
          { campo: "fechaVencimientoPermiso", label: "Vto. Permiso Internacional", obligatorioSistema: false },
        ]
      },
      detalle_transportista: {
        label: "Detalle de transportista",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "pais", label: "País", obligatorioSistema: false },
          { campo: "idFiscal", label: "Documento/ID Fiscal", obligatorioSistema: false },
          { campo: "condicionIvaTributaria", label: "Condición IVA/Tributaria", obligatorioSistema: false },
          { campo: "domicilio", label: "Domicilio", obligatorioSistema: false },
          { campo: "email", label: "Email", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
          { campo: "paut", label: "PAUT", obligatorioSistema: false },
          { campo: "permisoInternacional", label: "Permiso Internacional", obligatorioSistema: false },
          { campo: "fechaVencimientoPermiso", label: "Vto. Permiso Internacional", obligatorioSistema: false },
        ]
      }
    }
  },
  choferes: {
    label: "Choferes",
    formularios: {
      alta_chofer: {
        label: "Alta de chofer",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "dni", label: "DNI", obligatorioSistema: false },
          { campo: "cuit", label: "CUIT", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
          { campo: "licencia", label: "N.° licencia", obligatorioSistema: false },
          { campo: "licenciaVence", label: "Vencimiento de licencia", obligatorioSistema: false },
          // Las opciones de pertenencia (flota propia / transportista externo) ya no
          // van acá: se configuran con Tenant.tipoFlota ("Campos por empresa" → General).
        ],
      },
      edicion_chofer: {
        label: "Edición de chofer",
        campos: [
          { campo: "nombre", label: "Nombre", obligatorioSistema: true },
          { campo: "dni", label: "DNI", obligatorioSistema: false },
          { campo: "cuit", label: "CUIT", obligatorioSistema: false },
          { campo: "telefono", label: "Teléfono", obligatorioSistema: false },
          { campo: "licencia", label: "N.° licencia", obligatorioSistema: false },
          { campo: "licenciaVence", label: "Vencimiento de licencia", obligatorioSistema: false },
        ],
      },
    },
  },
  vehiculos: {
    label: "Vehículos",
    formularios: {
      alta_vehiculo: {
        label: "Alta de vehículo",
        campos: [
          { campo: "patente", label: "Patente", obligatorioSistema: true },
          { campo: "tipo", label: "Tipo", obligatorioSistema: false },
          { campo: "marca", label: "Marca", obligatorioSistema: false },
          { campo: "modelo", label: "Modelo", obligatorioSistema: false },
          { campo: "anio", label: "Año", obligatorioSistema: false },
          { campo: "nroChasis", label: "Nro. de chasis", obligatorioSistema: false },
          { campo: "poliza", label: "Póliza", obligatorioSistema: false },
          { campo: "vencimientoPoliza", label: "Vencimiento de póliza", obligatorioSistema: false },
          { campo: "tara", label: "Tara", obligatorioSistema: false },
          { campo: "precinto", label: "Precinto", obligatorioSistema: false },
        ]
      },
      edicion_vehiculo: {
        label: "Edición de vehículo",
        campos: [
          { campo: "patente", label: "Patente", obligatorioSistema: true },
          { campo: "tipo", label: "Tipo", obligatorioSistema: false },
          { campo: "marca", label: "Marca", obligatorioSistema: false },
          { campo: "modelo", label: "Modelo", obligatorioSistema: false },
          { campo: "anio", label: "Año", obligatorioSistema: false },
          { campo: "nroChasis", label: "Nro. de chasis", obligatorioSistema: false },
          { campo: "poliza", label: "Póliza", obligatorioSistema: false },
          { campo: "vencimientoPoliza", label: "Vencimiento de póliza", obligatorioSistema: false },
          { campo: "tara", label: "Tara", obligatorioSistema: false },
          { campo: "precinto", label: "Precinto", obligatorioSistema: false },
          { campo: "activo", label: "Estado (Activo)", obligatorioSistema: false },
        ]
      },
      detalle_vehiculo: {
        label: "Detalle de vehículo",
        campos: [
          { campo: "patente", label: "Patente", obligatorioSistema: true },
          { campo: "tipo", label: "Tipo", obligatorioSistema: false },
          { campo: "marca", label: "Marca", obligatorioSistema: false },
          { campo: "modelo", label: "Modelo", obligatorioSistema: false },
          { campo: "poliza", label: "Póliza", obligatorioSistema: false },
          { campo: "activo", label: "Estado", obligatorioSistema: false },
          { campo: "anio", label: "Año", obligatorioSistema: false },
          { campo: "kmActual", label: "Km. Actual", obligatorioSistema: false },
          { campo: "createdAt", label: "Alta", obligatorioSistema: false },
        ]
      }
    }
  },
  liquidaciones: {
    label: "Liquidaciones",
    formularios: {
      alta_liquidacion: {
        label: "Alta de liquidación",
        campos: [
          { campo: "fechaDesde", label: "Fecha desde", obligatorioSistema: false },
          { campo: "fechaHasta", label: "Fecha hasta", obligatorioSistema: false },
        ],
      },
      edicion_liquidacion: {
        label: "Edición de liquidación",
        campos: [
          { campo: "fechaDesde", label: "Fecha desde", obligatorioSistema: false },
          { campo: "fechaHasta", label: "Fecha hasta", obligatorioSistema: false },
        ],
      },
    },
  },
};

export function getCatalogoFormulario(modulo: string, formulario: string): CampoCatalogo[] {
  return FIELD_CATALOG[modulo]?.formularios?.[formulario]?.campos ?? [];
}

export function getCatalogoModulo(modulo: string): Record<string, FormularioCatalogo> {
  return FIELD_CATALOG[modulo]?.formularios ?? {};
}