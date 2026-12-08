import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In, IsNull } from 'typeorm';
import { Inventario } from './entities/inventario.entity';
import { InventarioLote } from './entities/inventario-lote.entity';
import { InventarioMovimiento } from './entities/inventario-movimiento.entity';
import { InventarioDevolucion, type LoteDevolucionSnapshot } from './entities/inventario-devolucion.entity';
import { CreateInventarioDto } from './dto/create-inventario.dto';
import { UpdateInventarioDto } from './dto/update-inventario.dto';

@Injectable()
export class InventarioService implements OnModuleInit {
    constructor(
        @InjectRepository(Inventario)
        private inventarioRepository: Repository<Inventario>,
        @InjectRepository(InventarioLote)
        private loteRepository: Repository<InventarioLote>,
        @InjectRepository(InventarioMovimiento)
        private movimientoRepository: Repository<InventarioMovimiento>,
        @InjectRepository(InventarioDevolucion)
        private devolucionRepository: Repository<InventarioDevolucion>,
    ) { }

    async onModuleInit() {
        try {
            const manager = this.inventarioRepository.manager;
            await manager.query(`
                ALTER TABLE inventario ADD COLUMN IF NOT EXISTS stock_inicial DOUBLE PRECISION DEFAULT 0;
                ALTER TABLE inventario ADD COLUMN IF NOT EXISTS entradas DOUBLE PRECISION DEFAULT 0;
                ALTER TABLE inventario ADD COLUMN IF NOT EXISTS salidas DOUBLE PRECISION DEFAULT 0;
                UPDATE inventario SET stock_inicial = COALESCE(cantidad_existente, 0) WHERE stock_inicial IS NULL;
                UPDATE inventario SET entradas = 0 WHERE entradas IS NULL;
                UPDATE inventario SET salidas = 0 WHERE salidas IS NULL;
            `);
            await this.reconciliarInventario();
        } catch (e) {
            console.warn('Inventario auto-migration notice:', e);
        }
    }

    /**
     * Reconcilia de forma segura e idempotente:
     * 1) stock_inicial duplicado por migraciones antiguas cuando entradas > 0 sin LOTE-INICIAL.
     * 2) Lotes y entradas desfasadas por ediciones previas en detalle_material_pedido.
     * 3) Recálculo de cantidad_existente = max(0, stock_inicial + entradas - salidas).
     */
    async reconciliarInventario() {
        const manager = this.inventarioRepository.manager;

        // 1. Corregir stock_inicial inflado artificialmente en ítems que nacieron con 0 y solo tuvieron compras
        await manager.query(`
            UPDATE inventario i
            SET stock_inicial = 0
            WHERE COALESCE(i.stock_inicial, 0) > 0
              AND COALESCE(i.entradas, 0) > 0
              AND ABS(COALESCE(i.stock_inicial, 0) - COALESCE(i.cantidad_existente, 0)) < 0.001
              AND ABS((COALESCE(i.entradas, 0) - COALESCE(i.salidas, 0)) - COALESCE(i.cantidad_existente, 0)) < 0.001
              AND NOT EXISTS (
                  SELECT 1 FROM inventario_lotes l
                  WHERE l.idinventario = i.id AND l.nro_lote = 'LOTE-INICIAL' AND l.estado != 'anulado'
              )
              AND NOT EXISTS (
                  SELECT 1 FROM inventario_movimientos m
                  WHERE m.idinventario = i.id AND m.tipo_movimiento = 'ENTRADA_INICIAL'
              );
        `);

        // 2. Sincronizar lotes de compra cuya cantidad_inicial difiera de detalle_material_pedido activo
        const lotesDesfasados = await manager.query(`
            SELECT
                l.id AS lote_id,
                l.idinventario,
                l.cantidad_inicial AS lote_inicial,
                l.cantidad_disponible AS lote_disponible,
                d.cantidad AS detalle_cantidad,
                d.precio_unitario AS detalle_costo
            FROM inventario_lotes l
            INNER JOIN detalle_material_pedido d ON d.id = l.iddetalle_material_pedido
            INNER JOIN material_pedido mp ON mp.id = d.idmaterial_pedido
            WHERE l.estado IN ('activo', 'agotado')
              AND mp.estado = 'activo'
              AND ABS(COALESCE(l.cantidad_inicial, 0) - COALESCE(d.cantidad, 0)) > 0.0001
        `);

        const inventariosConLoteActualizado = new Set<number>();

        for (const row of lotesDesfasados) {
            const loteId = Number(row.lote_id);
            const invId = Number(row.idinventario);
            const oldInicial = Number(row.lote_inicial || 0);
            const oldDisp = Number(row.lote_disponible || 0);
            const newInicial = Number(row.detalle_cantidad || 0);
            const diff = Number((newInicial - oldInicial).toFixed(4));
            let newDisp = Math.max(0, Number((oldDisp + diff).toFixed(4)));

            // Si el lote ganó disponibilidad y había salidas excedentes sin lote (idlote IS NULL), asignarlas al lote
            if (diff > 0 && newDisp > 0.0001) {
                const movsSinLote = await this.movimientoRepository.find({
                    where: {
                        idinventario: invId,
                        idlote: IsNull(),
                        tipo_movimiento: In(['SALIDA_ORDEN', 'SALIDA_VENTA_DIRECTA']),
                    },
                    order: { fecha: 'ASC', id: 'ASC' },
                });

                for (const mov of movsSinLote) {
                    if (newDisp <= 0.0001) break;
                    const cantMov = Number(mov.cantidad || 0);
                    if (cantMov <= 0) continue;

                    if (cantMov <= newDisp + 0.0001) {
                        mov.idlote = loteId;
                        mov.costo_unitario = Number(row.detalle_costo || mov.costo_unitario || 0);
                        await this.movimientoRepository.save(mov);
                        newDisp = Math.max(0, Number((newDisp - cantMov).toFixed(4)));
                    } else {
                        const asignable = newDisp;
                        mov.cantidad = Number((cantMov - asignable).toFixed(4));
                        await this.movimientoRepository.save(mov);

                        await this.movimientoRepository.save(
                            this.movimientoRepository.create({
                                idinventario: invId,
                                idlote: loteId,
                                tipo_movimiento: mov.tipo_movimiento,
                                cantidad: asignable,
                                costo_unitario: Number(row.detalle_costo || mov.costo_unitario || 0),
                                precio_venta_unitario: Number(mov.precio_venta_unitario || 0),
                                idorden_trabajo: mov.idorden_trabajo,
                                iddetalle_orden_trabajo: mov.iddetalle_orden_trabajo,
                                observaciones: mov.observaciones,
                                idusuario: mov.idusuario,
                            }),
                        );
                        newDisp = 0;
                    }
                }
            }

            const newEstado = newDisp > 0.0001 ? 'activo' : 'agotado';
            await manager.query(
                `UPDATE inventario_lotes
                 SET cantidad_inicial = $1, cantidad_disponible = $2, costo_unitario = $3, estado = $4
                 WHERE id = $5`,
                [newInicial, newDisp, Number(row.detalle_costo || 0), newEstado, loteId],
            );

            // Actualizar también el movimiento ENTRADA_COMPRA asociado a este lote
            await manager.query(
                `UPDATE inventario_movimientos
                 SET cantidad = $1, costo_unitario = $2
                 WHERE idlote = $3 AND tipo_movimiento = 'ENTRADA_COMPRA'`,
                [newInicial, Number(row.detalle_costo || 0), loteId],
            );

            inventariosConLoteActualizado.add(invId);
        }

        // 3. Recalcular inventario.entradas y cantidad_existente para ítems con compras activas que no cuadren
        const comprasPorInv = await manager.query(`
            SELECT
                d.idinventario,
                SUM(COALESCE(d.cantidad, 0)) AS total_compras
            FROM detalle_material_pedido d
            INNER JOIN material_pedido mp ON mp.id = d.idmaterial_pedido
            WHERE mp.estado = 'activo'
            GROUP BY d.idinventario
        `);

        for (const row of comprasPorInv) {
            const invId = Number(row.idinventario);
            const totalCompras = Number(Number(row.total_compras || 0).toFixed(4));
            const inv = await this.inventarioRepository.findOneBy({ id: invId });
            if (!inv) continue;

            const currentEntradas = Number(inv.entradas || 0);
            const expectedStock = Math.max(
                0,
                Number((Number(inv.stock_inicial || 0) + totalCompras - Number(inv.salidas || 0)).toFixed(4)),
            );

            if (
                Math.abs(currentEntradas - totalCompras) > 0.0001 ||
                Math.abs(Number(inv.cantidad_existente || 0) - expectedStock) > 0.0001 ||
                inventariosConLoteActualizado.has(invId)
            ) {
                inv.entradas = totalCompras;
                inv.cantidad_existente = expectedStock;
                await this.inventarioRepository.save(inv);
            }
        }
    }

    async create(createInventarioDto: CreateInventarioDto, sucursalId: number | null = null): Promise<Inventario> {
        const stockInicial = Number(createInventarioDto.stock_inicial ?? createInventarioDto.cantidad_existente ?? 0);
        const nuevo = this.inventarioRepository.create({
            ...createInventarioDto,
            stock_inicial: stockInicial,
            entradas: 0,
            salidas: 0,
            cantidad_existente: stockInicial,
            precio_compra: Number(createInventarioDto.precio_compra || 0),
            precio_venta: Number(createInventarioDto.precio_venta || 0),
            sucursal: sucursalId ? ({ id: sucursalId } as any) : null,
        });

        const saved = await this.inventarioRepository.save(nuevo);

        // Si se crea con stock inicial > 0, crear el primer lote inicial y movimiento
        if (stockInicial > 0) {
            const lote = this.loteRepository.create({
                idinventario: saved.id,
                nro_lote: 'LOTE-INICIAL',
                cantidad_inicial: stockInicial,
                cantidad_disponible: stockInicial,
                costo_unitario: Number(saved.precio_compra || 0),
                precio_venta_sugerido: Number(saved.precio_venta || 0),
                estado: 'activo',
                observaciones: 'Stock inicial registrado al dar de alta el producto',
            });
            const savedLote = await this.loteRepository.save(lote);

            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: saved.id,
                    idlote: savedLote.id,
                    tipo_movimiento: 'ENTRADA_INICIAL',
                    cantidad: stockInicial,
                    costo_unitario: Number(saved.precio_compra || 0),
                    precio_venta_unitario: Number(saved.precio_venta || 0),
                    saldo_stock_resultante: stockInicial,
                    observaciones: 'Ingreso por stock inicial',
                    idusuario: createInventarioDto.idusuario ? Number(createInventarioDto.idusuario) : undefined,
                })
            );
        }

        return saved;
    }

    async findAll(sucursalId: number | null = null) {
        const whereClause: any = {};
        if (sucursalId) {
            whereClause.sucursal = { id: sucursalId };
        }

        return await this.inventarioRepository.find({
            where: whereClause,
            relations: ['sucursal', 'unidad_medida', 'grupo_inventario'],
            order: {
                descripcion: 'ASC',
            },
        });
    }

    async searchByDescription(searchTerm: string) {
        return this.inventarioRepository
            .createQueryBuilder('inventario')
            .leftJoinAndSelect('inventario.unidad_medida', 'unidad_medida')
            .leftJoinAndSelect('inventario.grupo_inventario', 'grupo_inventario')
            .where('LOWER(inventario.descripcion) LIKE LOWER(:searchTerm)', {
                searchTerm: `%${searchTerm}%`
            })
            .andWhere('inventario.estado = :estado', { estado: 'activo' })
            .getMany();
    }

    async findOne(id: number) {
        const inventario = await this.inventarioRepository.findOne({
            where: { id },
            relations: ['sucursal', 'unidad_medida', 'grupo_inventario'],
        });
        if (!inventario) {
            throw new NotFoundException(`Registro de inventario con ID ${id} no encontrado`);
        }
        return inventario;
    }

    /**
     * Lista lotes activos con stock disponible > 0, incluyendo datos de compra y proveedor.
     * Ordenados del más antiguo al más reciente (FIFO).
     */
    async findLotesActivos(sucursalId: number | null = null, idinventario?: number) {
        const manager = this.inventarioRepository.manager;
        const params: any[] = [];
        let sql = `
            SELECT
                l.id,
                l.idinventario,
                l.idmaterial_pedido,
                l.iddetalle_material_pedido,
                l.fecha_ingreso,
                l.nro_lote,
                l.cantidad_inicial,
                l.cantidad_disponible,
                l.costo_unitario,
                l.precio_venta_sugerido,
                l.estado,
                l.observaciones,
                p.fecha AS fecha_pedido,
                prov.proveedor AS proveedor_nombre
            FROM inventario_lotes l
            INNER JOIN inventario i ON i.id = l.idinventario
            LEFT JOIN material_pedido p ON p.id = l.idmaterial_pedido
            LEFT JOIN proveedores prov ON prov.id = p.idproveedor
            WHERE l.estado = 'activo'
              AND COALESCE(l.cantidad_disponible, 0) > 0.0001
        `;

        if (idinventario) {
            params.push(idinventario);
            sql += ` AND l.idinventario = $${params.length}`;
        }
        if (sucursalId) {
            params.push(sucursalId);
            sql += ` AND (i.sucursal_id = $${params.length} OR i.sucursal_id IS NULL)`;
        }

        sql += ` ORDER BY l.idinventario ASC, l.fecha_ingreso ASC, l.id ASC`;

        const rows = await manager.query(sql, params);
        return rows.map((r: any) => ({
            id: Number(r.id),
            idinventario: Number(r.idinventario),
            idmaterial_pedido: r.idmaterial_pedido ? Number(r.idmaterial_pedido) : null,
            iddetalle_material_pedido: r.iddetalle_material_pedido ? Number(r.iddetalle_material_pedido) : null,
            fecha_ingreso: r.fecha_ingreso,
            fecha_pedido: r.fecha_pedido || null,
            nro_lote: r.nro_lote || `LOTE-${r.id}`,
            cantidad_inicial: Number(r.cantidad_inicial || 0),
            cantidad_disponible: Number(r.cantidad_disponible || 0),
            costo_unitario: Number(r.costo_unitario || 0),
            precio_venta_sugerido: Number(r.precio_venta_sugerido || 0),
            estado: r.estado,
            observaciones: r.observaciones || null,
            proveedor_nombre: r.proveedor_nombre || null,
        }));
    }

    async findLoteById(idlote: number) {
        return await this.loteRepository.findOneBy({ id: idlote });
    }

    async findConsumosByDetalles(detalleIds: number[]) {
        if (!detalleIds || detalleIds.length === 0) return [];
        const manager = this.inventarioRepository.manager;
        return await manager.query(
            `SELECT
                m.id AS movimiento_id,
                m.iddetalle_orden_trabajo,
                m.idlote,
                m.cantidad,
                m.costo_unitario,
                m.fecha AS fecha_salida,
                l.nro_lote,
                l.fecha_ingreso,
                l.cantidad_disponible AS lote_cantidad_disponible,
                l.estado AS lote_estado,
                p.fecha AS fecha_pedido,
                prov.proveedor AS proveedor_nombre
             FROM inventario_movimientos m
             LEFT JOIN inventario_lotes l ON l.id = m.idlote
             LEFT JOIN material_pedido p ON p.id = l.idmaterial_pedido
             LEFT JOIN proveedores prov ON prov.id = p.idproveedor
             WHERE m.iddetalle_orden_trabajo = ANY($1)
               AND m.tipo_movimiento = 'SALIDA_ORDEN'
             ORDER BY m.id ASC`,
            [detalleIds],
        );
    }

    async update(id: number, updateInventarioDto: UpdateInventarioDto) {
        const inventario = await this.findOne(id);
        const oldStockInicial = Number(inventario.stock_inicial || 0);

        this.inventarioRepository.merge(inventario, updateInventarioDto);

        // Si se actualiza el stock inicial manualmente, recalcular cantidad existente
        if (updateInventarioDto.stock_inicial !== undefined) {
            const diff = Number(updateInventarioDto.stock_inicial) - oldStockInicial;
            if (diff !== 0) {
                // Actualizar o crear lote inicial
                let loteInicial = await this.loteRepository.findOne({
                    where: { idinventario: id, nro_lote: 'LOTE-INICIAL' }
                });
                if (loteInicial) {
                    loteInicial.cantidad_inicial = Number(updateInventarioDto.stock_inicial);
                    loteInicial.cantidad_disponible = Math.max(0, Number(loteInicial.cantidad_disponible) + diff);
                    loteInicial.costo_unitario = Number(inventario.precio_compra || 0);
                    loteInicial.precio_venta_sugerido = Number(inventario.precio_venta || 0);
                    await this.loteRepository.save(loteInicial);
                } else if (Number(updateInventarioDto.stock_inicial) > 0) {
                    await this.loteRepository.save(this.loteRepository.create({
                        idinventario: id,
                        nro_lote: 'LOTE-INICIAL',
                        cantidad_inicial: Number(updateInventarioDto.stock_inicial),
                        cantidad_disponible: Number(updateInventarioDto.stock_inicial),
                        costo_unitario: Number(inventario.precio_compra || 0),
                        precio_venta_sugerido: Number(inventario.precio_venta || 0),
                        estado: 'activo',
                        observaciones: 'Stock inicial actualizado',
                    }));
                }
            }
        }

        const stockIni = Number(inventario.stock_inicial || 0);
        const ent = Number(inventario.entradas || 0);
        const sal = Number(inventario.salidas || 0);
        inventario.cantidad_existente = Math.max(0, stockIni + ent - sal);

        return await this.inventarioRepository.save(inventario);
    }

    async remove(id: number) {
        const inventario = await this.findOne(id);
        return await this.inventarioRepository.remove(inventario);
    }

    /**
     * REGISTRO DE INGRESO POR COMPRA / PEDIDO DE MATERIAL (Nuevo Lote)
     */
    async registrarIngresoLote(params: {
        idinventario: number;
        idmaterial_pedido?: number;
        iddetalle_material_pedido?: number;
        cantidad: number;
        costo_unitario: number;
        precio_venta_sugerido?: number;
        nro_lote?: string;
        observaciones?: string;
        idusuario?: number;
    }) {
        const cant = Number(params.cantidad);
        if (cant <= 0) return null;

        const inventario = await this.findOne(params.idinventario);

        // 1. Crear nuevo lote
        const lote = this.loteRepository.create({
            idinventario: params.idinventario,
            idmaterial_pedido: params.idmaterial_pedido,
            iddetalle_material_pedido: params.iddetalle_material_pedido,
            nro_lote: params.nro_lote || (params.idmaterial_pedido ? `LOTE-COMPRA-${params.idmaterial_pedido}` : 'LOTE-COMPRA'),
            cantidad_inicial: cant,
            cantidad_disponible: cant,
            costo_unitario: Number(params.costo_unitario || 0),
            precio_venta_sugerido: Number(params.precio_venta_sugerido || inventario.precio_venta || 0),
            estado: 'activo',
            observaciones: params.observaciones || 'Ingreso por compra / pedido de material',
        });
        const savedLote = await this.loteRepository.save(lote);

        // 2. Actualizar inventario acumulado
        inventario.entradas = Number(inventario.entradas || 0) + cant;
        inventario.precio_compra = Number(params.costo_unitario);
        if (params.precio_venta_sugerido && Number(params.precio_venta_sugerido) > 0) {
            inventario.precio_venta = Number(params.precio_venta_sugerido);
        }
        inventario.cantidad_existente = Math.max(0, Number(inventario.stock_inicial || 0) + Number(inventario.entradas) - Number(inventario.salidas || 0));
        await this.inventarioRepository.save(inventario);

        // 3. Registrar movimiento Kardex
        await this.movimientoRepository.save(
            this.movimientoRepository.create({
                idinventario: params.idinventario,
                idlote: savedLote.id,
                tipo_movimiento: 'ENTRADA_COMPRA',
                cantidad: cant,
                costo_unitario: Number(params.costo_unitario || 0),
                precio_venta_unitario: Number(inventario.precio_venta || 0),
                idmaterial_pedido: params.idmaterial_pedido,
                saldo_stock_resultante: inventario.cantidad_existente,
                observaciones: params.observaciones || `Ingreso de compra Lote #${savedLote.id} (${params.nro_lote || ''})`,
                idusuario: params.idusuario,
            })
        );

        return savedLote;
    }

    /**
     * ACTUALIZAR INGRESO DE UN ITEM ESPECÍFICO DE COMPRA
     * Sincroniza el lote asociado, el movimiento ENTRADA_COMPRA, inventario.entradas y cantidad_existente.
     */
    async actualizarIngresoDetalle(params: {
        iddetalle_material_pedido: number;
        idinventario: number;
        oldCantidad: number;
        newCantidad: number;
        costo_unitario?: number;
        precio_venta_sugerido?: number;
    }) {
        const oldCant = Number(params.oldCantidad || 0);
        const newCant = Number(params.newCantidad || 0);
        if (newCant <= 0) {
            throw new BadRequestException('La cantidad del ítem de compra debe ser mayor a 0.');
        }

        const diff = Number((newCant - oldCant).toFixed(4));

        // Buscar el lote asociado a este detalle (activo o agotado)
        const lote = await this.loteRepository.findOne({
            where: {
                iddetalle_material_pedido: params.iddetalle_material_pedido,
                estado: In(['activo', 'agotado']),
            },
        });

        if (lote) {
            const inicial = Number(lote.cantidad_inicial || 0);
            const disponible = Number(lote.cantidad_disponible || 0);
            const consumido = Math.max(0, Number((inicial - disponible).toFixed(4)));

            if (newCant < consumido - 0.0001) {
                const inv = await this.inventarioRepository.findOneBy({ id: lote.idinventario });
                const nombreItem = inv?.descripcion || `Item #${lote.idinventario}`;
                throw new BadRequestException(
                    `No se puede reducir la cantidad de "${nombreItem}" a ${newCant} porque ya se consumieron ${consumido} unidades de este lote en órdenes de trabajo.`,
                );
            }

            lote.cantidad_inicial = newCant;
            lote.cantidad_disponible = Math.max(0, Number((newCant - consumido).toFixed(4)));
            lote.estado = lote.cantidad_disponible > 0.0001 ? 'activo' : 'agotado';
            if (params.costo_unitario !== undefined) {
                lote.costo_unitario = Number(params.costo_unitario);
            }
            if (params.precio_venta_sugerido && Number(params.precio_venta_sugerido) > 0) {
                lote.precio_venta_sugerido = Number(params.precio_venta_sugerido);
            }
            await this.loteRepository.save(lote);

            // Actualizar el movimiento ENTRADA_COMPRA original de este lote
            const movEntrada = await this.movimientoRepository.findOne({
                where: { idlote: lote.id, tipo_movimiento: 'ENTRADA_COMPRA' },
            });
            if (movEntrada) {
                movEntrada.cantidad = newCant;
                if (params.costo_unitario !== undefined) {
                    movEntrada.costo_unitario = Number(params.costo_unitario);
                }
                await this.movimientoRepository.save(movEntrada);
            }
        }

        const inventario = await this.inventarioRepository.findOneBy({ id: params.idinventario });
        if (inventario) {
            if (diff !== 0) {
                inventario.entradas = Math.max(0, Number((Number(inventario.entradas || 0) + diff).toFixed(4)));
            }
            if (params.costo_unitario !== undefined) {
                inventario.precio_compra = Number(params.costo_unitario);
            }
            if (params.precio_venta_sugerido && Number(params.precio_venta_sugerido) > 0) {
                inventario.precio_venta = Number(params.precio_venta_sugerido);
            }
            inventario.cantidad_existente = Math.max(
                0,
                Number(
                    (
                        Number(inventario.stock_inicial || 0) +
                        Number(inventario.entradas || 0) -
                        Number(inventario.salidas || 0)
                    ).toFixed(4),
                ),
            );
            await this.inventarioRepository.save(inventario);
        }
    }

    /**
     * DESCONTAR STOCK POR LOTE ESPECÍFICO O MÉTODO FIFO (PEPS: Primeras Entradas, Primeras Salidas)
     * Si se especifica `idlote`, descuenta directamente de ese lote (validando su saldo).
     * Si no se especifica `idlote`, descuenta del lote más antiguo con saldo disponible hasta completarlo.
     * Retorna el costo real calculado desde los lotes consumidos.
     */
    async descontarStockFIFO(params: {
        idinventario: number;
        cantidad: number;
        idorden_trabajo: number;
        iddetalle_orden_trabajo: number;
        idlote?: number;
        idusuario?: number;
    }): Promise<{
        costoTotal: number;
        costoUnitarioPromedio: number;
        lotesUsados: Array<{ idlote: number | null; nro_lote: string | null; cantidad: number; costo_unitario: number }>;
    }> {
        const cantRequerida = Number(params.cantidad);
        if (cantRequerida <= 0) {
            return { costoTotal: 0, costoUnitarioPromedio: 0, lotesUsados: [] };
        }

        const inventario = await this.findOne(params.idinventario);
        let costoTotal = 0;
        const lotesUsados: Array<{ idlote: number | null; nro_lote: string | null; cantidad: number; costo_unitario: number }> = [];

        // Caso A: El usuario eligió un lote específico
        if (params.idlote) {
            const lote = await this.loteRepository.findOne({
                where: {
                    id: Number(params.idlote),
                    idinventario: params.idinventario,
                },
            });

            if (!lote) {
                throw new BadRequestException(
                    `El lote #${params.idlote} no existe o no pertenece al producto "${inventario.descripcion}".`,
                );
            }

            const disponible = Number(lote.cantidad_disponible || 0);
            if (lote.estado !== 'activo' || disponible + 0.0001 < cantRequerida) {
                throw new BadRequestException(
                    `Stock insuficiente en el lote ${lote.nro_lote || `#${lote.id}`} de "${inventario.descripcion}". Solicitado: ${cantRequerida}, disponible en lote: ${disponible}.`,
                );
            }

            lote.cantidad_disponible = Math.max(0, Number((disponible - cantRequerida).toFixed(4)));
            if (lote.cantidad_disponible <= 0.0001) {
                lote.estado = 'agotado';
            }
            await this.loteRepository.save(lote);

            const costoUnit = Number(lote.costo_unitario || 0);
            costoTotal = Number((costoUnit * cantRequerida).toFixed(2));
            lotesUsados.push({
                idlote: lote.id,
                nro_lote: lote.nro_lote || `LOTE-${lote.id}`,
                cantidad: cantRequerida,
                costo_unitario: costoUnit,
            });

            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: lote.id,
                    tipo_movimiento: 'SALIDA_ORDEN',
                    cantidad: cantRequerida,
                    costo_unitario: costoUnit,
                    precio_venta_unitario: Number(inventario.precio_venta || 0),
                    idorden_trabajo: params.idorden_trabajo,
                    iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                    observaciones: `Consumo en Orden #${params.idorden_trabajo} descontado del Lote #${lote.id} (${lote.nro_lote || 'S/N'}) · P.Compra: Bs ${costoUnit.toFixed(2)}`,
                    idusuario: params.idusuario,
                })
            );

            inventario.salidas = Number((Number(inventario.salidas || 0) + cantRequerida).toFixed(4));
            inventario.cantidad_existente = Math.max(
                0,
                Number((Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas)).toFixed(4)),
            );
            await this.inventarioRepository.save(inventario);

            return {
                costoTotal,
                costoUnitarioPromedio: costoUnit,
                lotesUsados,
            };
        }

        // Caso B: Descuento automático FIFO (PEPS)
        const lotes = await this.loteRepository.find({
            where: {
                idinventario: params.idinventario,
                estado: 'activo',
            },
            order: {
                fecha_ingreso: 'ASC',
                id: 'ASC',
            },
        });

        let restante = cantRequerida;

        for (const lote of lotes) {
            if (restante <= 0.0001) break;
            const disponible = Number(lote.cantidad_disponible || 0);
            if (disponible <= 0) continue;

            const aDescontar = Math.min(disponible, restante);
            lote.cantidad_disponible = Math.max(0, Number((disponible - aDescontar).toFixed(4)));

            if (lote.cantidad_disponible <= 0.0001) {
                lote.estado = 'agotado';
            }
            await this.loteRepository.save(lote);

            const costoUnit = Number(lote.costo_unitario || 0);
            costoTotal += costoUnit * aDescontar;
            lotesUsados.push({
                idlote: lote.id,
                nro_lote: lote.nro_lote || `LOTE-${lote.id}`,
                cantidad: aDescontar,
                costo_unitario: costoUnit,
            });

            // Registrar movimiento de salida ligado al lote y a la orden de trabajo
            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: lote.id,
                    tipo_movimiento: 'SALIDA_ORDEN',
                    cantidad: aDescontar,
                    costo_unitario: costoUnit,
                    precio_venta_unitario: Number(inventario.precio_venta || 0),
                    idorden_trabajo: params.idorden_trabajo,
                    iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                    observaciones: `Consumo en Orden #${params.idorden_trabajo} descontado del Lote #${lote.id} (${lote.nro_lote || 'S/N'})`,
                    idusuario: params.idusuario,
                })
            );

            restante -= aDescontar;
        }

        // Si se requirió más cantidad que los lotes disponibles (stock insuficiente en lotes), registrar el restante
        if (restante > 0.0001) {
            const costoFallback = Number(inventario.precio_compra || 0);
            costoTotal += costoFallback * restante;
            lotesUsados.push({
                idlote: null,
                nro_lote: null,
                cantidad: restante,
                costo_unitario: costoFallback,
            });

            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: null,
                    tipo_movimiento: 'SALIDA_ORDEN',
                    cantidad: restante,
                    costo_unitario: costoFallback,
                    precio_venta_unitario: Number(inventario.precio_venta || 0),
                    idorden_trabajo: params.idorden_trabajo,
                    iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                    observaciones: `Consumo excedente sin lote activo en Orden #${params.idorden_trabajo}`,
                    idusuario: params.idusuario,
                })
            );
        }

        // Actualizar acumuladores del inventario
        inventario.salidas = Number((Number(inventario.salidas || 0) + cantRequerida).toFixed(4));
        inventario.cantidad_existente = Math.max(
            0,
            Number((Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas)).toFixed(4)),
        );
        await this.inventarioRepository.save(inventario);

        const costoTotalRedondeado = Number(costoTotal.toFixed(2));
        const costoUnitarioPromedio = cantRequerida > 0 ? Number((costoTotalRedondeado / cantRequerida).toFixed(2)) : 0;

        return {
            costoTotal: costoTotalRedondeado,
            costoUnitarioPromedio,
            lotesUsados,
        };
    }

    /**
     * Descuenta stock directamente para ventas de insumos/aditivos en Otros Ingresos
     */
    async descontarStockDirecto(params: {
        idinventario: number;
        cantidad: number;
        idusuario?: number | null;
        motivo?: string;
        precio_venta?: number;
    }): Promise<void> {
        const inventario = await this.inventarioRepository.findOneBy({ id: params.idinventario });
        if (!inventario) throw new NotFoundException(`Producto de inventario #${params.idinventario} no encontrado`);

        const cantRequerida = Number(params.cantidad);
        if (cantRequerida <= 0) return;

        const lotes = await this.loteRepository.find({
            where: {
                idinventario: params.idinventario,
                estado: 'activo',
            },
            order: {
                fecha_ingreso: 'ASC',
                id: 'ASC',
            },
        });

        let restante = cantRequerida;

        for (const lote of lotes) {
            if (restante <= 0.0001) break;
            const disponible = Number(lote.cantidad_disponible || 0);
            if (disponible <= 0) continue;

            const aDescontar = Math.min(disponible, restante);
            lote.cantidad_disponible = Math.max(0, Number((disponible - aDescontar).toFixed(4)));

            if (lote.cantidad_disponible <= 0.0001) {
                lote.estado = 'agotado';
            }
            await this.loteRepository.save(lote);

            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: lote.id,
                    tipo_movimiento: 'SALIDA_VENTA_DIRECTA',
                    cantidad: aDescontar,
                    costo_unitario: Number(lote.costo_unitario || 0),
                    precio_venta_unitario: Number(params.precio_venta ?? inventario.precio_venta ?? 0),
                    observaciones: params.motivo || `Venta directa descontada del Lote #${lote.id} (${lote.nro_lote || 'S/N'})`,
                    idusuario: params.idusuario,
                })
            );

            restante -= aDescontar;
        }

        if (restante > 0.0001) {
            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: null,
                    tipo_movimiento: 'SALIDA_VENTA_DIRECTA',
                    cantidad: restante,
                    costo_unitario: Number(inventario.precio_compra || 0),
                    precio_venta_unitario: Number(params.precio_venta ?? inventario.precio_venta ?? 0),
                    observaciones: params.motivo ? `${params.motivo} (excedente sin lote)` : `Venta directa excedente sin lote activo`,
                    idusuario: params.idusuario,
                })
            );
        }

        inventario.salidas = Number(inventario.salidas || 0) + cantRequerida;
        inventario.cantidad_existente = Math.max(0, Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas));
        await this.inventarioRepository.save(inventario);
    }

    /**
     * Restituye stock en caso de anulación o eliminación de una venta directa
     */
    async restituirStockDirecto(params: {
        idinventario: number;
        cantidad: number;
        idusuario?: number | null;
        motivo?: string;
    }): Promise<void> {
        const inventario = await this.inventarioRepository.findOneBy({ id: params.idinventario });
        if (!inventario) return;

        const cantARestituir = Number(params.cantidad);
        if (cantARestituir <= 0) return;

        await this.movimientoRepository.save(
            this.movimientoRepository.create({
                idinventario: params.idinventario,
                idlote: null,
                tipo_movimiento: 'AJUSTE_POSITIVO',
                cantidad: cantARestituir,
                costo_unitario: Number(inventario.precio_compra || 0),
                precio_venta_unitario: Number(inventario.precio_venta || 0),
                observaciones: params.motivo || `Restitución de stock por anulación/eliminación de venta directa`,
                idusuario: params.idusuario,
            })
        );

        inventario.salidas = Math.max(0, Number(inventario.salidas || 0) - cantARestituir);
        inventario.cantidad_existente = Math.max(0, Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas));
        await this.inventarioRepository.save(inventario);
    }

    /**
     * HELPER: Restituye stock a los lotes indicados, registra DEVOLUCION_ORDEN en Kardex,
     * descuenta/limpia las SALIDA_ORDEN correspondientes y recalcula acumuladores de inventario.
     */
    private async restituirLotesYStock(params: {
        idinventario: number;
        idorden_trabajo: number | null;
        iddetalle_orden_trabajo: number | null;
        slices: LoteDevolucionSnapshot[];
        observacionKardex: string;
        idusuario?: number | null;
    }) {
        let totalDevuelto = 0;

        for (const slice of params.slices) {
            const cant = Number(slice.cantidad || 0);
            if (cant <= 0) continue;
            totalDevuelto += cant;

            if (slice.idlote) {
                const lote = await this.loteRepository.findOneBy({ id: slice.idlote });
                if (lote) {
                    lote.cantidad_disponible = Number((Number(lote.cantidad_disponible || 0) + cant).toFixed(4));
                    if (lote.estado === 'agotado') {
                        lote.estado = 'activo';
                    }
                    await this.loteRepository.save(lote);
                }
            }

            await this.movimientoRepository.save(
                this.movimientoRepository.create({
                    idinventario: params.idinventario,
                    idlote: slice.idlote,
                    tipo_movimiento: 'DEVOLUCION_ORDEN',
                    cantidad: cant,
                    costo_unitario: slice.costo_unitario,
                    precio_venta_unitario: slice.precio_venta_unitario,
                    idorden_trabajo: params.idorden_trabajo,
                    iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                    observaciones: params.observacionKardex,
                    idusuario: params.idusuario ?? null,
                }),
            );

            // Ajustar o eliminar el movimiento SALIDA_ORDEN original para mantener consistencia en trazabilidad de lotes
            if (slice.movimiento_id) {
                const movSalida = await this.movimientoRepository.findOneBy({ id: slice.movimiento_id });
                if (movSalida) {
                    const restanteMov = Number((Number(movSalida.cantidad || 0) - cant).toFixed(4));
                    if (restanteMov <= 0.0001) {
                        await this.movimientoRepository.remove(movSalida);
                    } else {
                        movSalida.cantidad = restanteMov;
                        await this.movimientoRepository.save(movSalida);
                    }
                }
            }
        }

        if (totalDevuelto > 0) {
            const inventario = await this.inventarioRepository.findOneBy({ id: params.idinventario });
            if (inventario) {
                inventario.salidas = Math.max(0, Number((Number(inventario.salidas || 0) - totalDevuelto).toFixed(4)));
                inventario.cantidad_existente = Math.max(
                    0,
                    Number((Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas || 0)).toFixed(4)),
                );
                await this.inventarioRepository.save(inventario);
            }
        }
    }

    /**
     * REVERTIR CONSUMO DE UNA ORDEN DE TRABAJO (Reintegro inmediato desde almacén)
     */
    async revertirConsumoOrden(iddetalle_orden_trabajo: number) {
        const movimientos = await this.movimientoRepository.find({
            where: {
                iddetalle_orden_trabajo,
                tipo_movimiento: 'SALIDA_ORDEN',
            },
        });

        if (!movimientos || movimientos.length === 0) return;

        const slices: LoteDevolucionSnapshot[] = movimientos.map((mov) => ({
            movimiento_id: mov.id,
            idlote: mov.idlote,
            cantidad: Number(mov.cantidad || 0),
            costo_unitario: Number(mov.costo_unitario || 0),
            precio_venta_unitario: Number(mov.precio_venta_unitario || 0),
        }));

        await this.restituirLotesYStock({
            idinventario: movimientos[0].idinventario,
            idorden_trabajo: movimientos[0].idorden_trabajo,
            iddetalle_orden_trabajo,
            slices,
            observacionKardex: `Devolución de stock por anulación/descarte en detalle #${iddetalle_orden_trabajo}`,
            idusuario: movimientos[0].idusuario,
        });
    }

    /**
     * CREAR DEVOLUCIÓN PENDIENTE DE VISTO BUENO FÍSICO EN ALMACÉN
     */
    async crearDevolucionPendiente(params: {
        idinventario: number;
        idorden_trabajo: number | null;
        iddetalle_orden_trabajo: number;
        sucursal_id?: number | null;
        detalle_descripcion?: string | null;
        cantidad: number;
        motivo?: string;
        observaciones_asesor?: string | null;
        idusuario_solicita?: number | null;
        usuario_solicita_nombre?: string | null;
    }): Promise<InventarioDevolucion> {
        const cantObjetivo = Number(params.cantidad || 0);
        const inventario = await this.findOne(params.idinventario);

        // Obtener salidas FIFO ligadas a este detalle que aún no estén comprometidas en otra devolución pendiente
        const movimientos = await this.movimientoRepository.find({
            where: {
                iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                tipo_movimiento: 'SALIDA_ORDEN',
            },
            order: { id: 'DESC' },
        });

        const pendientesPrevias = await this.devolucionRepository.find({
            where: {
                iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
                estado: 'pendiente',
            },
        });

        const reservadoPorMov = new Map<number, number>();
        for (const dev of pendientesPrevias) {
            for (const s of dev.lotes_snapshot || []) {
                if (s.movimiento_id) {
                    reservadoPorMov.set(s.movimiento_id, (reservadoPorMov.get(s.movimiento_id) || 0) + Number(s.cantidad || 0));
                }
            }
        }

        const slices: LoteDevolucionSnapshot[] = [];
        let restante = cantObjetivo;

        for (const mov of movimientos) {
            if (restante <= 0.0001) break;
            const yaReservado = reservadoPorMov.get(mov.id) || 0;
            const disponibleMov = Math.max(0, Number(mov.cantidad || 0) - yaReservado);
            if (disponibleMov <= 0.0001) continue;

            const tomar = Math.min(disponibleMov, restante);
            slices.push({
                movimiento_id: mov.id,
                idlote: mov.idlote,
                cantidad: Number(tomar.toFixed(4)),
                costo_unitario: Number(mov.costo_unitario || 0),
                precio_venta_unitario: Number(mov.precio_venta_unitario || 0),
            });
            restante = Number((restante - tomar).toFixed(4));
        }

        // Fallback si no existieran movimientos SALIDA_ORDEN suficientes
        if (restante > 0.0001) {
            slices.push({
                idlote: null,
                cantidad: Number(restante.toFixed(4)),
                costo_unitario: Number(inventario.precio_compra || 0),
                precio_venta_unitario: Number(inventario.precio_venta || 0),
            });
        }

        const devolucion = this.devolucionRepository.create({
            idinventario: params.idinventario,
            idorden_trabajo: params.idorden_trabajo,
            iddetalle_orden_trabajo: params.iddetalle_orden_trabajo,
            sucursal_id: params.sucursal_id ?? null,
            detalle_descripcion: params.detalle_descripcion || inventario.descripcion,
            cantidad: cantObjetivo,
            lotes_snapshot: slices,
            motivo: params.motivo || 'Retirado desde Orden de Trabajo',
            estado: 'pendiente',
            observaciones_asesor: params.observaciones_asesor ?? null,
            idusuario_solicita: params.idusuario_solicita ?? null,
            usuario_solicita_nombre: params.usuario_solicita_nombre ?? null,
        });

        return await this.devolucionRepository.save(devolucion);
    }

    async cancelarDevolucionPendientePorDetalle(iddetalle_orden_trabajo: number): Promise<boolean> {
        const pendientes = await this.devolucionRepository.find({
            where: {
                iddetalle_orden_trabajo,
                estado: 'pendiente',
            },
        });
        if (pendientes.length === 0) return false;
        await this.devolucionRepository.remove(pendientes);
        return true;
    }

    async findDevoluciones(sucursalId?: number | null, estado?: string): Promise<InventarioDevolucion[]> {
        const qb = this.devolucionRepository.createQueryBuilder('d')
            .leftJoinAndSelect('d.inventario', 'inventario')
            .leftJoinAndSelect('inventario.unidad_medida', 'unidad')
            .leftJoinAndSelect('d.orden_trabajo', 'orden')
            .leftJoinAndSelect('orden.marca_auto', 'marca')
            .orderBy('d.fecha_solicitud', 'DESC')
            .addOrderBy('d.id', 'DESC');

        if (sucursalId) {
            qb.andWhere('(d.sucursal_id = :sucursalId OR d.sucursal_id IS NULL)', { sucursalId });
        }

        if (estado && estado !== 'todos') {
            qb.andWhere('d.estado = :estado', { estado });
        }

        return await qb.getMany();
    }

    async countDevolucionesPendientes(sucursalId?: number | null): Promise<{ count: number }> {
        const qb = this.devolucionRepository.createQueryBuilder('d')
            .where('d.estado = :estado', { estado: 'pendiente' });

        if (sucursalId) {
            qb.andWhere('(d.sucursal_id = :sucursalId OR d.sucursal_id IS NULL)', { sucursalId });
        }

        const count = await qb.getCount();
        return { count };
    }

    async confirmarDevolucion(
        id: number,
        data: { idusuario?: number; usuario_nombre?: string; observaciones?: string },
    ): Promise<InventarioDevolucion> {
        const dev = await this.devolucionRepository.findOne({ where: { id } });
        if (!dev) {
            throw new NotFoundException(`Devolución #${id} no encontrada`);
        }
        if (dev.estado !== 'pendiente') {
            throw new BadRequestException(`La devolución #${id} ya fue procesada (${dev.estado}).`);
        }

        const slices: LoteDevolucionSnapshot[] =
            dev.lotes_snapshot && dev.lotes_snapshot.length > 0
                ? dev.lotes_snapshot
                : [{
                    idlote: null,
                    cantidad: Number(dev.cantidad || 0),
                    costo_unitario: Number(dev.inventario?.precio_compra || 0),
                    precio_venta_unitario: Number(dev.inventario?.precio_venta || 0),
                }];

        const otText = dev.idorden_trabajo ? `OT #${dev.idorden_trabajo}` : 'Orden de Trabajo';
        await this.restituirLotesYStock({
            idinventario: dev.idinventario,
            idorden_trabajo: dev.idorden_trabajo,
            iddetalle_orden_trabajo: dev.iddetalle_orden_trabajo,
            slices,
            observacionKardex: `Retorno físico confirmado en almacén (${otText})${data.observaciones ? ` - ${data.observaciones}` : ''}`,
            idusuario: data.idusuario ?? dev.idusuario_solicita,
        });

        dev.estado = 'recibido';
        dev.idusuario_almacen = data.idusuario ?? null;
        dev.usuario_almacen_nombre = data.usuario_nombre ?? null;
        dev.observaciones_almacen = data.observaciones?.trim() || null;
        dev.fecha_resolucion = new Date();

        return await this.devolucionRepository.save(dev);
    }

    async rechazarDevolucion(
        id: number,
        data: { idusuario?: number; usuario_nombre?: string; observaciones?: string },
    ): Promise<InventarioDevolucion> {
        const dev = await this.devolucionRepository.findOne({ where: { id } });
        if (!dev) {
            throw new NotFoundException(`Devolución #${id} no encontrada`);
        }
        if (dev.estado !== 'pendiente') {
            throw new BadRequestException(`La devolución #${id} ya fue procesada (${dev.estado}).`);
        }

        dev.estado = 'rechazado';
        dev.idusuario_almacen = data.idusuario ?? null;
        dev.usuario_almacen_nombre = data.usuario_nombre ?? null;
        dev.observaciones_almacen = data.observaciones?.trim() || 'No devuelto en físico / pérdida reportada por almacén';
        dev.fecha_resolucion = new Date();

        return await this.devolucionRepository.save(dev);
    }

    /**
     * OBTENER KARDEX Y TRAZABILIDAD COMPLETA DE UN PRODUCTO
     */
    async getKardexByInventario(idinventario: number) {
        const item = await this.findOne(idinventario);
        const manager = this.inventarioRepository.manager;

        // 1. Lotes con datos de compras/pedidos y proveedores
        const lotes = await manager.query(
            `SELECT l.*, 
                    p.fecha as fecha_pedido, 
                    prov.proveedor as proveedor_nombre,
                    prov.telefono as proveedor_telefono
             FROM inventario_lotes l
             LEFT JOIN material_pedido p ON l.idmaterial_pedido = p.id
             LEFT JOIN proveedores prov ON p.idproveedor = prov.id
             WHERE l.idinventario = $1
             ORDER BY l.fecha_ingreso DESC, l.id DESC`,
            [idinventario]
        );

        // 2. Salidas detalladas por orden de trabajo
        const salidasOrdenes = await manager.query(
            `SELECT m.*,
                    ot.id as orden_id,
                    ot.vehiculo_placa,
                    ot.vehiculo_modelo,
                    ot.cliente_nombre,
                    ot.fecha_registro as orden_fecha,
                    l.nro_lote,
                    l.costo_unitario as lote_costo_unitario
             FROM inventario_movimientos m
             LEFT JOIN ordenes_trabajo ot ON m.idorden_trabajo = ot.id
             LEFT JOIN inventario_lotes l ON m.idlote = l.id
             WHERE m.idinventario = $1 AND m.tipo_movimiento = 'SALIDA_ORDEN'
             ORDER BY m.fecha DESC, m.id DESC`,
            [idinventario]
        );

        // Agrupar consumos en cada lote correspondiente
        const lotesConConsumos = lotes.map((lote: any) => {
            const consumos = salidasOrdenes.filter((s: any) => Number(s.idlote) === Number(lote.id));
            const totalConsumido = consumos.reduce((acc: number, curr: any) => acc + Number(curr.cantidad || 0), 0);
            return {
                ...lote,
                consumos,
                totalConsumido,
            };
        });

        // 3. Todos los movimientos (Kardex integral)
        const movimientos = await manager.query(
            `SELECT m.*, 
                    ot.vehiculo_placa,
                    ot.cliente_nombre,
                    l.nro_lote
             FROM inventario_movimientos m
             LEFT JOIN ordenes_trabajo ot ON m.idorden_trabajo = ot.id
             LEFT JOIN inventario_lotes l ON m.idlote = l.id
             WHERE m.idinventario = $1
             ORDER BY m.fecha DESC, m.id DESC`,
            [idinventario]
        );

        return {
            item,
            lotes: lotesConConsumos,
            salidasOrdenes,
            movimientos,
        };
    }

    /**
     * REVERTIR INGRESO POR ANULACIÓN / ELIMINACIÓN DE COMPRA (PEDIDO)
     * Descuenta del stock de inventario, anula el lote asociado y registra movimiento en Kardex.
     */
    async revertirIngresoCompra(idmaterial_pedido: number) {
        // 1. Buscar todos los lotes asociados a este pedido (activos o ya agotados)
        const lotes = await this.loteRepository.find({
            where: { idmaterial_pedido, estado: In(['activo', 'agotado']) },
        });

        // 2. Verificar si alguno de los lotes ya tuvo consumos en órdenes de trabajo
        for (const lote of lotes) {
            const inicial = Number(lote.cantidad_inicial || 0);
            const disponible = Number(lote.cantidad_disponible || 0);
            const consumido = Number((inicial - disponible).toFixed(4));
            if (consumido > 0.0001) {
                const inv = await this.inventarioRepository.findOneBy({ id: lote.idinventario });
                const nombreItem = inv?.descripcion || `Item #${lote.idinventario}`;
                throw new BadRequestException(
                    `No se puede eliminar la compra porque ya se consumieron ${consumido} unidades de "${nombreItem}" en órdenes de trabajo.`
                );
            }
        }

        // 3. Revertir cada lote del pedido
        for (const lote of lotes) {
            const cant = Number(lote.cantidad_inicial || 0);
            const inventario = await this.inventarioRepository.findOneBy({ id: lote.idinventario });

            if (inventario) {
                inventario.entradas = Math.max(0, Number((Number(inventario.entradas || 0) - cant).toFixed(4)));
                inventario.cantidad_existente = Math.max(
                    0,
                    Number((Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas || 0)).toFixed(4))
                );
                await this.inventarioRepository.save(inventario);

                // Registrar movimiento Kardex de anulación
                await this.movimientoRepository.save(
                    this.movimientoRepository.create({
                        idinventario: lote.idinventario,
                        idlote: lote.id,
                        tipo_movimiento: 'AJUSTE_NEGATIVO',
                        cantidad: cant,
                        costo_unitario: Number(lote.costo_unitario || 0),
                        precio_venta_unitario: Number(inventario.precio_venta || 0),
                        idmaterial_pedido,
                        saldo_stock_resultante: inventario.cantidad_existente,
                        observaciones: `Anulación de compra / pedido #${idmaterial_pedido} (Lote #${lote.id})`,
                    })
                );
            }

            // Anular el lote
            lote.estado = 'anulado';
            lote.cantidad_disponible = 0;
            await this.loteRepository.save(lote);
        }

        // 4. Fallback si no existían lotes pero sí detalles de pedido
        if (lotes.length === 0) {
            const detalles = await this.inventarioRepository.manager.query(
                `SELECT id, idinventario, cantidad, precio_unitario FROM detalle_material_pedido WHERE idmaterial_pedido = $1`,
                [idmaterial_pedido]
            );
            for (const det of detalles) {
                const inv = await this.inventarioRepository.findOneBy({ id: Number(det.idinventario) });
                if (inv) {
                    const cant = Number(det.cantidad || 0);
                    inv.entradas = Math.max(0, Number((Number(inv.entradas || 0) - cant).toFixed(4)));
                    inv.cantidad_existente = Math.max(
                        0,
                        Number((Number(inv.stock_inicial || 0) + Number(inv.entradas || 0) - Number(inv.salidas || 0)).toFixed(4))
                    );
                    await this.inventarioRepository.save(inv);

                    await this.movimientoRepository.save(
                        this.movimientoRepository.create({
                            idinventario: Number(det.idinventario),
                            idlote: null,
                            tipo_movimiento: 'AJUSTE_NEGATIVO',
                            cantidad: cant,
                            costo_unitario: Number(det.precio_unitario || 0),
                            precio_venta_unitario: Number(inv.precio_venta || 0),
                            idmaterial_pedido,
                            saldo_stock_resultante: inv.cantidad_existente,
                            observaciones: `Anulación de compra / pedido #${idmaterial_pedido} (sin lote)`,
                        })
                    );
                }
            }
        }

        return { success: true, lotesRevertidos: lotes.length };
    }

    /**
     * REVERTIR INGRESO DE UN ITEM ESPECÍFICO DE COMPRA
     */
    async revertirIngresoDetalle(iddetalle_material_pedido: number) {
        const lote = await this.loteRepository.findOne({
            where: { iddetalle_material_pedido, estado: In(['activo', 'agotado']) },
        });

        if (lote) {
            const inicial = Number(lote.cantidad_inicial || 0);
            const disponible = Number(lote.cantidad_disponible || 0);
            const consumido = Number((inicial - disponible).toFixed(4));
            if (consumido > 0.0001) {
                const inv = await this.inventarioRepository.findOneBy({ id: lote.idinventario });
                const nombreItem = inv?.descripcion || `Item #${lote.idinventario}`;
                throw new BadRequestException(
                    `No se puede eliminar el item porque ya se consumieron ${consumido} unidades de "${nombreItem}" en órdenes de trabajo.`
                );
            }

            const cant = Number(lote.cantidad_inicial || 0);
            const inventario = await this.inventarioRepository.findOneBy({ id: lote.idinventario });
            if (inventario) {
                inventario.entradas = Math.max(0, Number((Number(inventario.entradas || 0) - cant).toFixed(4)));
                inventario.cantidad_existente = Math.max(
                    0,
                    Number((Number(inventario.stock_inicial || 0) + Number(inventario.entradas || 0) - Number(inventario.salidas || 0)).toFixed(4))
                );
                await this.inventarioRepository.save(inventario);

                await this.movimientoRepository.save(
                    this.movimientoRepository.create({
                        idinventario: lote.idinventario,
                        idlote: lote.id,
                        tipo_movimiento: 'AJUSTE_NEGATIVO',
                        cantidad: cant,
                        costo_unitario: Number(lote.costo_unitario || 0),
                        precio_venta_unitario: Number(inventario.precio_venta || 0),
                        idmaterial_pedido: lote.idmaterial_pedido,
                        saldo_stock_resultante: inventario.cantidad_existente,
                        observaciones: `Eliminación de item #${iddetalle_material_pedido} en compra (Lote #${lote.id})`,
                    })
                );
            }

            lote.estado = 'anulado';
            lote.cantidad_disponible = 0;
            await this.loteRepository.save(lote);
        } else {
            // Fallback si no tiene lote
            const detalles = await this.inventarioRepository.manager.query(
                `SELECT id, idinventario, cantidad, precio_unitario, idmaterial_pedido FROM detalle_material_pedido WHERE id = $1`,
                [iddetalle_material_pedido]
            );
            if (detalles.length > 0) {
                const det = detalles[0];
                const inv = await this.inventarioRepository.findOneBy({ id: Number(det.idinventario) });
                if (inv) {
                    const cant = Number(det.cantidad || 0);
                    inv.entradas = Math.max(0, Number((Number(inv.entradas || 0) - cant).toFixed(4)));
                    inv.cantidad_existente = Math.max(
                        0,
                        Number((Number(inv.stock_inicial || 0) + Number(inv.entradas || 0) - Number(inv.salidas || 0)).toFixed(4))
                    );
                    await this.inventarioRepository.save(inv);
                }
            }
        }
    }
}
