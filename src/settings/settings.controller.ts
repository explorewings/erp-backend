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
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcryptjs';
import { and, eq } from 'drizzle-orm';
import { JwtGuard } from '../auth/guards/jwt.guard';
import { Roles, RolesGuard } from '../auth/guards/roles.guard';
import { DRIZZLE, DrizzleDb } from '../database.module';
import { access, accessItems, NewUserRow, UserRow, users } from '../schema';
import { UsersService } from '../users/users.service';
import type { AuthUser } from '../auth/auth.service';
import { isUniqueViolation } from '../crm/db-errors';
import { countUserDeals, releaseUserDeals } from '../crm/release-user-deals';
import { CheckUserAvailabilityDto } from './dto/check-user-availability.dto';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';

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
        const { constraint } = ((error as { cause?: unknown }).cause ?? error) as { constraint?: string };
        if (constraint === 'users_username_unique_idx') {
          throw new ConflictException({
            code: 'USERNAME_EXISTS',
            field: 'username',
            message: 'Username already exists.',
          });
        }
        if (constraint === 'users_email_unique_idx') {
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

  /** What deactivating or deleting this user would unassign. */
  @Get('users/:id/deal-count')
  @Roles('superadmin', 'superuser')
  userDealCount(@Param('id', ParseUUIDPipe) id: string) {
    return countUserDeals(this.db, id);
  }

  /** Deactivating a user also unassigns every deal they own. */
  @Patch('users/:id')
  @Roles('superadmin', 'superuser')
  async updateUser(
    @Req() req: { user: AuthUser },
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
      const updated = await this.db.transaction(async (tx) => {
        if (updates.status === 'inactive' && existing.status !== 'inactive') {
          await releaseUserDeals(tx, existing, req.user, 'user_deactivated');
        }
        const [row] = await tx.update(users).set(updates).where(eq(users.id, id)).returning();
        return row;
      });
      // Fallback if the where syntax above is unsupported by this drizzle version.
      if (!updated) {
        throw new BadRequestException('User not found or update failed.');
      }
      const { passwordHash: _passwordHash, ...rest } = updated;
      return rest;
    } catch (error: any) {
      if (isUniqueViolation(error)) {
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
        await releaseUserDeals(tx, existing, req.user, 'user_deleted');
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