import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { and, desc, eq, exists, ne, or, sql } from 'drizzle-orm';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { clientImports, clients } from '../schema';
import { logClientActivities } from '../clients/client-activity';
import { ClientsService } from '../clients/clients.service';
import { CreateClientImportDto } from './dto/create-client-import.dto';
import { AppendClientImportBatchDto } from './dto/append-client-import-batch.dto';

@Injectable()
export class ClientImportsService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDb,
    private readonly clientsService: ClientsService,
  ) {}

  async create(dto: CreateClientImportDto, userId: string) {
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('Enter an import name.');

    const [created] = await this.db
      .insert(clientImports)
      .values({ name, totalRows: dto.totalRows, createdBy: userId })
      .returning();
    if (!created) throw new Error('Unable to create client import.');
    return created;
  }

  async list() {
    return this.db
      .select({
        id: clientImports.id,
        name: clientImports.name,
        status: clientImports.status,
        totalRows: clientImports.totalRows,
        importedRows: clientImports.importedRows,
        clientCount: sql<number>`(
          SELECT count(*)::int
          FROM ${clients}
          WHERE ${clients.importId} = ${clientImports.id}
        )`,
        createdAt: clientImports.createdAt,
        completedAt: clientImports.completedAt,
      })
      .from(clientImports)
      .where(or(
        ne(clientImports.status, 'completed'),
        exists(
          this.db
            .select({ id: clients.id })
            .from(clients)
            .where(eq(clients.importId, clientImports.id)),
        ),
      ))
      .orderBy(desc(clientImports.createdAt), desc(clientImports.id));
  }

  async remove(id: number) {
    return this.db.transaction(async (tx) => {
      const [clientImport] = await tx
        .select()
        .from(clientImports)
        .where(eq(clientImports.id, id))
        .for('update');
      if (!clientImport) throw new NotFoundException('Client import not found.');
      if (clientImport.status === 'processing') {
        throw new BadRequestException('Wait for the client import to finish before deleting it.');
      }

      const [remaining] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(clients)
        .where(eq(clients.importId, id));
      if ((remaining?.count ?? 0) > 0) {
        throw new BadRequestException('Delete all imported clients before removing this import.');
      }

      const [deleted] = await tx
        .delete(clientImports)
        .where(eq(clientImports.id, id))
        .returning({ id: clientImports.id });
      if (!deleted) throw new Error('Unable to delete client import.');
      return deleted;
    });
  }

  async appendBatch(id: number, userId: string, dto: AppendClientImportBatchDto) {
    return this.db.transaction(async (tx) => {
      const [clientImport] = await tx
        .select()
        .from(clientImports)
        .where(eq(clientImports.id, id))
        .for('update');
      this.assertOwnedProcessingImport(clientImport, userId);

      if (dto.rows.length > clientImport.totalRows - clientImport.importedRows) {
        throw new BadRequestException('This batch exceeds the remaining rows for the import.');
      }

      const normalizedRows = dto.rows.map((row) => ({
        ...this.clientsService.normalizeClientInput(row),
        importId: id,
        source: 'imported' as const,
        createdBy: userId,
      }));
      // People who are already clients are skipped, not added twice.
      const inserted = await this.clientsService.insertNew(tx, normalizedRows);
      // One statement for the whole batch (per-row inserts slowed imports down).
      await logClientActivities(
        tx,
        inserted.map(({ id: clientId }) => ({
          clientId,
          actorId: userId,
          action: 'created' as const,
          meta: { source: 'imported', importId: id, importName: clientImport.name },
        })),
      );

      // Rows handled so far, skipped ones included: the import is done when it reaches totalRows.
      const importedRows = clientImport.importedRows + normalizedRows.length;
      const [updated] = await tx
        .update(clientImports)
        .set({ importedRows })
        .where(eq(clientImports.id, id))
        .returning();
      if (!updated) throw new Error('Unable to update client import progress.');
      return {
        ...updated,
        createdCount: inserted.length,
        duplicateCount: normalizedRows.length - inserted.length,
      };
    });
  }

  async complete(id: number, userId: string) {
    return this.db.transaction(async (tx) => {
      const [clientImport] = await tx
        .select()
        .from(clientImports)
        .where(eq(clientImports.id, id))
        .for('update');
      this.assertOwnedProcessingImport(clientImport, userId);

      if (clientImport.importedRows !== clientImport.totalRows) {
        throw new BadRequestException('The import cannot be completed until all rows are processed.');
      }

      const [completed] = await tx
        .update(clientImports)
        .set({ status: 'completed', completedAt: new Date() })
        .where(eq(clientImports.id, id))
        .returning();
      if (!completed) throw new Error('Unable to complete client import.');
      return completed;
    });
  }

  async fail(id: number, userId: string) {
    return this.db.transaction(async (tx) => {
      const [clientImport] = await tx
        .select()
        .from(clientImports)
        .where(eq(clientImports.id, id))
        .for('update');
      this.assertOwnedProcessingImport(clientImport, userId);

      const [failed] = await tx
        .update(clientImports)
        .set({ status: 'failed', completedAt: new Date() })
        .where(and(eq(clientImports.id, id), eq(clientImports.createdBy, userId)))
        .returning();
      if (!failed) throw new Error('Unable to mark client import as failed.');
      return failed;
    });
  }

  private assertOwnedProcessingImport(
    clientImport: typeof clientImports.$inferSelect | undefined,
    userId: string,
  ): asserts clientImport is typeof clientImports.$inferSelect {
    if (!clientImport) throw new NotFoundException('Client import not found.');
    if (clientImport.createdBy !== userId) {
      throw new ForbiddenException('You cannot modify this client import.');
    }
    if (clientImport.status !== 'processing') {
      throw new BadRequestException('This client import is no longer processing.');
    }
  }
}
