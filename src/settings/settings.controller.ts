import {
  BadRequestException,
  Body,
  Controller,
  ConflictException,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { and, eq, sql } from 'drizzle-orm';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { Roles, RolesGuard } from '../auth/guards/roles.guard';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { access, accessItems, crmDeals, crmPipelines, NewUserRow, UserRow, users } from '../schema';
import { UsersService } from '../users/users.service';
import type { AuthUser } from '../auth/auth.service';
import { logClientActivities } from '../clients/client-activity';
import { logPipelineActivities, PipelineActivityEntry } from '../crm/pipeline-activity';
import { CheckUserAvailabilityDto } from './dto/check-user-availability.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';

function isUniqueViolation(
  error: unknown,
): error is { code: '23505'; constraint?: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === '23505'
  )
}

@Controller('settings')
@UseGuards(JwtGuard, RolesGuard)
export class SettingsController {
  constructor(
    private readonly users: UsersService,
    @Inject(DRIZZLE) private readonly db: DrizzleDb,
  ) {}

  @Get('users')
  @Roles('superadmin', 'superuser')
  async getUsers(
    @Query('search') search?: string,
    @Query('limit') limit?: string,
  ) {
    // No search term keeps the existing full-list behaviour.
    if (search === undefined && limit === undefined) return this.users.findAll();
    return this.users.search(search, Math.min(Math.max(Number(limit) || 20, 1), 50));
  }

  @Post('users/check-availability')
  @Roles('superadmin', 'superuser')
  async checkUserAvailability(@Body() dto: CheckUserAvailabilityDto) {
    const [username, email] = await Promise.all([
      this.users.findByUsername(dto.username.trim()),
      this.users.findByEmail(dto.email),
    ]);

    return {
      usernameExists: Boolean(username),
      emailExists: Boolean(email),
    };
  }

  @Post('users')
  @HttpCode(201)
  @Roles('superadmin', 'superuser')
  async createUser(@Body() dto: CreateUserDto): Promise<Omit<UserRow, 'passwordHash'>> {
    const passwordHash = await bcrypt.hash(dto.password, 10);
    const values: NewUserRow = {
      username: dto.username.trim(),
      email: dto.email.trim().toLowerCase(),
      passwordHash,
      role: dto.role,
    };

    try {
      const created = await this.db.transaction(async (tx) => {
        const user = await tx
          .insert(users)
          .values(values)
          .returning()
          .then((rows) => rows[0]);
        if (!user) return undefined;

        if (dto.accessCodes !== undefined) {
          const codes = new Set(
            dto.accessCodes.filter((code) => /^[a-z0-9:_-]+$/i.test(code)),
          );
          const menuItems = await tx
            .select({ code: accessItems.code })
            .from(accessItems)
            .where(and(eq(accessItems.type, 'menu'), eq(accessItems.isActive, true)));

          const grants = menuItems
            .filter(({ code }) => code !== 'menu:settings' && codes.has(code))
            .map(({ code }) => ({
              userId: user.id,
              code,
              type: 'menu',
              allowed: true,
            }));
          if (grants.length > 0) {
            await tx.insert(access).values(grants);
          }
        }

        return user;
      });
      if (!created) {
        throw new BadRequestException('Unable to create user.');
      }
      const { passwordHash: _passwordHash, ...rest } = created;
      return rest;
    } catch (error: unknown) {
      if (isUniqueViolation(error)) {
        if (error.constraint === 'users_username_unique_idx') {
          throw new ConflictException({
            code: 'USERNAME_EXISTS',
            field: 'username',
            message: 'Username already exists.',
          });
        }
        if (error.constraint === 'users_email_unique_idx') {
          throw new ConflictException({
            code: 'EMAIL_EXISTS',
            field: 'email',
            message: 'Email already exists.',
          });
        }
      }
      throw error;
    }
  }

  @Patch('users/:id')
  @Roles('superadmin', 'superuser')
  async updateUser(
    @Param('id') id: string,
    @Body() dto: UpdateUserDto,
  ): Promise<Omit<UserRow, 'passwordHash'>> {
    const existing = await this.db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, id) });
    if (!existing) {
      throw new BadRequestException('User not found.');
    }
    if (
      (existing.role === 'superadmin' || existing.role === 'superuser') &&
      dto.status !== undefined
    ) {
      throw new BadRequestException('The superadmin account cannot be deactivated.');
    }

    const updates: Partial<NewUserRow> = {};

    if (dto.username !== undefined) updates.username = dto.username.trim();
    if (dto.email !== undefined) updates.email = dto.email.trim().toLowerCase();
    if (dto.role !== undefined) updates.role = dto.role;
    if (dto.status !== undefined) updates.status = dto.status;
    if (dto.password !== undefined) {
      updates.passwordHash = await bcrypt.hash(dto.password, 10);
    }

    if (Object.keys(updates).length === 0) {
      const { passwordHash: _passwordHash, ...rest } = existing;
      return rest;
    }

    try {
      const updated = await this.db
        .update(users)
        .set(updates)
        .where(eq(users.id, id))
        .returning()
        .then((rows) => rows[0]);
      // Fallback if the where syntax above is unsupported by this drizzle version.
      if (!updated) {
        throw new BadRequestException('User not found or update failed.');
      }
      const { passwordHash: _passwordHash, ...rest } = updated;
      return rest;
    } catch (error: any) {
      if (error?.code === '23505') {
        throw new BadRequestException('Username or email already exists.');
      }
      throw error;
    }
  }


  @Delete('users/:id')
  @Roles('superadmin', 'superuser')
  async deleteUser(
    @Req() req: { user: AuthUser },
    @Param('id') id: string,
  ): Promise<{ deleted: string }> {
    const existing = await this.db.query.users.findFirst({ where: (u, { eq }) => eq(u.id, id) });
    if (!existing) throw new BadRequestException('User not found.');
    if (existing.role === 'superadmin' || existing.role === 'superuser') {
      throw new BadRequestException('The superadmin account cannot be deleted.');
    }
    try {
      await this.db.transaction(async (tx) => {
        // Per-pipeline counts first, for the pipeline history (WI-1b).
        const owned = await tx
          .select({ pipelineId: crmDeals.pipelineId, count: sql<number>`count(*)::int` })
          .from(crmDeals)
          .where(eq(crmDeals.assignedUserId, id))
          .groupBy(crmDeals.pipelineId);
        const ownedDeals = await tx
          .select({
            id: crmDeals.id,
            clientId: crmDeals.clientId,
            pipelineId: crmDeals.pipelineId,
            pipelineName: crmPipelines.name,
          })
          .from(crmDeals)
          .innerJoin(crmPipelines, eq(crmPipelines.id, crmDeals.pipelineId))
          .where(eq(crmDeals.assignedUserId, id));
        await logClientActivities(
          tx,
          ownedDeals.map((deal) => ({
            clientId: deal.clientId,
            dealId: deal.id,
            actorId: req.user.id,
            action: 'assignment_changed' as const,
            meta: {
              pipelineId: deal.pipelineId,
              pipelineName: deal.pipelineName,
              fromUserId: id,
              fromUsername: existing.username,
              toUserId: null,
              reason: 'user_deleted' as const,
            },
          })),
        );
        // Their deals become unassigned, so nothing records how they were assigned any more.
        await tx
          .update(crmDeals)
          .set({ assignedUserId: null, assignmentSource: null, updatedAt: new Date() })
          .where(eq(crmDeals.assignedUserId, id));
        // A pipeline that sent every new deal to this user falls back to manual,
        // same as removing the single-user target from the pipeline's access list.
        const reset = await tx
          .update(crmPipelines)
          .set({ dealAssignmentMethod: 'manual', dealAssignmentUserId: null, updatedAt: new Date() })
          .where(eq(crmPipelines.dealAssignmentUserId, id))
          .returning({ id: crmPipelines.id });

        // One history row per pipeline where the delete unassigned deals or reset the rule.
        const countByPipeline = new Map(owned.map((row) => [row.pipelineId, row.count]));
        const resetIds = new Set(reset.map((row) => row.id));
        const actor = { id: req.user.id, username: req.user.username };
        const entries: PipelineActivityEntry[] = [
          ...[...resetIds].map((pipelineId) => ({
            pipelineId,
            action: 'rule_auto_changed' as const,
            actor,
            meta: {
              fromMethod: 'single_user',
              toMethod: 'manual',
              userId: id,
              username: existing.username,
              reason: 'user_deleted',
              dealsUnassigned: countByPipeline.get(pipelineId) ?? 0,
            },
          })),
          ...owned
            .filter((row) => !resetIds.has(row.pipelineId))
            .map((row) => ({
              pipelineId: row.pipelineId,
              action: 'deals_unassigned' as const,
              actor,
              meta: {
                source: null,
                userId: id,
                username: existing.username,
                count: row.count,
                reason: 'user_deleted',
              },
            })),
        ];
        await logPipelineActivities(tx, entries);

        await tx.delete(users).where(eq(users.id, id));
      });
    } catch (error) {
      // Calendar items reference the user with RESTRICT.
      const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
      if (code === '23503') {
        throw new BadRequestException('This user still owns or is assigned calendar items. Deactivate them instead.');
      }
      throw error;
    }
    return { deleted: id };
  }

}