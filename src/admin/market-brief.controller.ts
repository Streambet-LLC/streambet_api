import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpStatus,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import type { Request as ExpressRequest } from 'express';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { User } from '../users/entities/user.entity';
import { UserRole } from '../enums/user-role.enum';
import { ApiResponse } from '../common/types/api-response.interface';
import { MarketBriefService } from './market-brief.service';

interface RequestWithUser extends ExpressRequest {
  user: User;
}

/** The Market Brief: today's takeaway + one card per market (admin only). */
@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin/analytics/market/brief')
@UseGuards(JwtAuthGuard)
export class MarketBriefController {
  constructor(private readonly brief: MarketBriefService) {}

  private ensureAdmin(user: User) {
    if (user.role !== UserRole.ADMIN) {
      throw new ForbiddenException('Admin access required');
    }
  }

  @ApiOperation({ summary: "Today's market brief (refresh=1 rebuilds it now)" })
  @Get()
  async get(
    @Request() req: RequestWithUser,
    @Query('refresh') refresh?: string,
  ): Promise<ApiResponse> {
    this.ensureAdmin(req.user);
    const data = await this.brief.get({
      refresh: refresh === '1' || refresh === 'true',
      adminId: req.user.id,
    });
    return { status: HttpStatus.OK, message: 'Market brief', data };
  }

  @ApiOperation({ summary: "Email today's brief to the signed-in admin now" })
  @Post('email-me')
  async emailMe(@Request() req: RequestWithUser): Promise<ApiResponse> {
    this.ensureAdmin(req.user);
    if (!req.user.email) throw new BadRequestException('Your account has no email address.');
    const data = await this.brief.sendTest(req.user.email);
    return { status: HttpStatus.OK, message: 'Market brief sent', data };
  }
}
