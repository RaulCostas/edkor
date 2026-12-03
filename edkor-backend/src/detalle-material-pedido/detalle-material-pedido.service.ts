import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CreateDetalleMaterialPedidoDto } from './dto/create-detalle-material-pedido.dto';
import { UpdateDetalleMaterialPedidoDto } from './dto/update-detalle-material-pedido.dto';
import { DetalleMaterialPedido } from './entities/detalle-material-pedido.entity';
import { Inventario } from '../inventario/entities/inventario.entity';
import { InventarioService } from '../inventario/inventario.service';

@Injectable()
export class DetalleMaterialPedidoService {
  constructor(
    @InjectRepository(DetalleMaterialPedido)
    private readonly detalleRepository: Repository<DetalleMaterialPedido>,
    @InjectRepository(Inventario)
    private readonly inventarioRepository: Repository<Inventario>,
    private readonly inventarioService: InventarioService,
  ) { }

  async create(createDetalleDto: CreateDetalleMaterialPedidoDto) {
    const detalle = this.detalleRepository.create(createDetalleDto);
    const savedDetalle = await this.detalleRepository.save(detalle);

    // Registrar lote de compra y actualizar inventario con Kardex
    try {
      await this.inventarioService.registrarIngresoLote({
        idinventario: Number(createDetalleDto.idinventario),
        idmaterial_pedido: createDetalleDto.idmaterial_pedido ? Number(createDetalleDto.idmaterial_pedido) : undefined,
        iddetalle_material_pedido: savedDetalle.id,
        cantidad: Number(createDetalleDto.cantidad),
        costo_unitario: Number(createDetalleDto.precio_unitario),
        precio_venta_sugerido: createDetalleDto.precio_venta_sugerido ? Number(createDetalleDto.precio_venta_sugerido) : undefined,
        nro_lote: `LOTE-COMPRA-${createDetalleDto.idmaterial_pedido}`,
        observaciones: `Ingreso por Pedido #${createDetalleDto.idmaterial_pedido}`,
      });
    } catch (err) {
      console.error('Error registrando ingreso de lote:', err);
    }

    return savedDetalle;
  }

  async findAllByPedido(pedidoId: number) {
    return await this.detalleRepository.find({
      where: { idmaterial_pedido: pedidoId },
      relations: ['inventario', 'material_pedido'],
    });
  }

  async findOne(id: number) {
    const detalle = await this.detalleRepository.findOneBy({ id });
    if (!detalle) {
      throw new NotFoundException(`Detalle #${id} not found`);
    }
    return detalle;
  }

  async update(id: number, updateDto: UpdateDetalleMaterialPedidoDto) {
    const detalle = await this.findOne(id);
    const oldCantidad = Number(detalle.cantidad || 0);
    const oldInventarioId = Number(detalle.idinventario);
    const newInventarioId = updateDto.idinventario !== undefined ? Number(updateDto.idinventario) : oldInventarioId;
    const newCantidad = updateDto.cantidad !== undefined ? Number(updateDto.cantidad) : oldCantidad;

    if (newInventarioId !== oldInventarioId) {
      // Si cambió el producto del ítem, revertir el lote anterior (valida que no esté consumido) y registrar el nuevo
      await this.inventarioService.revertirIngresoDetalle(id);
      this.detalleRepository.merge(detalle, updateDto);
      const saved = await this.detalleRepository.save(detalle);

      await this.inventarioService.registrarIngresoLote({
        idinventario: newInventarioId,
        idmaterial_pedido: saved.idmaterial_pedido ? Number(saved.idmaterial_pedido) : undefined,
        iddetalle_material_pedido: saved.id,
        cantidad: newCantidad,
        costo_unitario: Number(updateDto.precio_unitario ?? saved.precio_unitario ?? 0),
        precio_venta_sugerido: updateDto.precio_venta_sugerido ? Number(updateDto.precio_venta_sugerido) : undefined,
        nro_lote: `LOTE-COMPRA-${saved.idmaterial_pedido}`,
        observaciones: `Ingreso actualizado por Pedido #${saved.idmaterial_pedido}`,
      });
      return saved;
    }

    // Validar y actualizar lote + entradas + cantidad_existente ANTES de guardar el detalle
    await this.inventarioService.actualizarIngresoDetalle({
      iddetalle_material_pedido: id,
      idinventario: oldInventarioId,
      oldCantidad,
      newCantidad,
      costo_unitario: updateDto.precio_unitario !== undefined ? Number(updateDto.precio_unitario) : undefined,
      precio_venta_sugerido: updateDto.precio_venta_sugerido ? Number(updateDto.precio_venta_sugerido) : undefined,
    });

    this.detalleRepository.merge(detalle, updateDto);
    return await this.detalleRepository.save(detalle);
  }

  async remove(id: number) {
    const detalle = await this.findOne(id);
    await this.inventarioService.revertirIngresoDetalle(id);
    return await this.detalleRepository.remove(detalle);
  }
}
