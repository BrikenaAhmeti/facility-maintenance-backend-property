import {
  Catch,
  Injectable,
  Logger,
  SetMetadata,
  type ArgumentsHost,
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { isUUID } from 'class-validator';
import { mergeMap } from 'rxjs';
import { ClientSnapshots } from '../clients/client-snapshots';
import type { AuthenticatedRequest } from '../shared/auth-decorators';
import { isRecord } from '../shared/event';
import { getStatusCode, HttpExceptionFilter } from '../shared/http-exception-filter';
import { PropertyAudit } from './property-audit';

const routeKey = Symbol('audit-route');
const attemptKey = Symbol('audit-attempt');

type AuditRoute = {
  action: string;
  target: string;
  fields: string[];
  batch: boolean;
};

type Resource = { id: string; clientId: string };
type AuditAttempt = AuditRoute & { actor?: string; clientId?: string; resource?: Resource };
type AuditRequest = AuthenticatedRequest & { [attemptKey]?: AuditAttempt };

export const Audited = (action: string, target: string, fields: string[] = [], batch = false) =>
  SetMetadata(routeKey, { action, target, fields, batch } satisfies AuditRoute);

export function auditResource(request: AuditRequest, { id, clientId }: Resource) {
  const attempt = request[attemptKey];
  if (attempt) attempt.resource = { id, clientId };
}

@Injectable()
export class AuditAttemptGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext) {
    const route = this.reflector.get<AuditRoute>(routeKey, context.getHandler());
    if (route) context.switchToHttp().getRequest<AuditRequest>()[attemptKey] = { ...route };
    return true;
  }
}

@Injectable()
export class PropertyAccessGuard implements CanActivate {
  constructor(private readonly snapshots: ClientSnapshots) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    if (!request.user) return true;
    const attempt = request[attemptKey];
    if (attempt) {
      attempt.actor = request.user.sub;
      if (typeof request.user.orgId === 'string' && isUUID(request.user.orgId)) {
        attempt.clientId = request.user.orgId;
      }
    }
    request.user = await this.snapshots.authorize(request.user);
    return true;
  }
}

@Injectable()
export class AuditActions implements NestInterceptor {
  constructor(
    private readonly audit: PropertyAudit,
    private readonly snapshots: ClientSnapshots,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>) {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    const attempt = request[attemptKey];
    if (!attempt) return next.handle();

    return next.handle().pipe(
      mergeMap(async (result) => {
        if (request.method === 'GET' && request.user) await this.snapshots.authorize(request.user);
        const payload: unknown = request.body;
        const changedFields = attempt.fields.filter(
          (field) =>
            request.method === 'DELETE' || (isRecord(payload) && Object.hasOwn(payload, field)),
        );
        const rows: unknown[] = Array.isArray(result)
          ? attempt.batch
            ? result
            : [result[0]]
          : [result];
        await this.audit.record(
          rows.map((row) => {
            const record = isRecord(row) ? row : {};
            const id =
              attempt.resource?.id ??
              (Array.isArray(result) && !attempt.batch
                ? request.params.id
                : (record.id ?? request.params.id));
            const clientId =
              attempt.resource?.clientId ??
              record.clientId ??
              attempt.clientId ??
              (attempt.action === 'layout.list' ? request.query.clientId : null);
            return {
              actor: attempt.actor,
              action: attempt.action,
              outcome: 'succeeded',
              changedFields,
              clientId: typeof clientId === 'string' && isUUID(clientId) ? clientId : null,
              target: { type: attempt.target, id: typeof id === 'string' ? id : undefined },
            };
          }),
        );
        return result;
      }),
    );
  }
}

@Catch()
export class AuditExceptionFilter extends HttpExceptionFilter {
  private readonly auditLogger = new Logger(AuditExceptionFilter.name);

  constructor(private readonly audit: PropertyAudit) {
    super();
  }

  async catch(exception: unknown, host: ArgumentsHost) {
    const request = host.switchToHttp().getRequest<AuditRequest>();
    const attempt = request[attemptKey];
    if (attempt) {
      try {
        await this.audit.record([
          {
            actor: attempt.actor,
            clientId: attempt.clientId ?? null,
            action: attempt.action,
            target: { type: attempt.target },
            changedFields: [],
            outcome: getStatusCode(exception) < 500 ? 'denied' : 'failed',
          },
        ]);
      } catch {
        this.auditLogger.error('Could not record the property audit outcome');
      }
    }
    super.catch(exception, host);
  }
}
