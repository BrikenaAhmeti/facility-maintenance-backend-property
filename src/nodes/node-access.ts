import { ForbiddenException } from '@nestjs/common';
import type { AuthenticatedUser } from '../shared/auth-decorators';

const platformRoles = ['platform_admin', 'dispatcher', 'our_technician'] as const;
const clientRoles = ['client_admin', 'client_user', 'client_technician'] as const;
export const nodeReaders = [...platformRoles, ...clientRoles];
export const nodeWriters = ['platform_admin', 'client_admin'] as const;

const ownClient = (user: AuthenticatedUser, requested?: string): string => {
  const clientId = typeof user.orgId === 'string' ? user.orgId.trim() : '';
  if (!clientId || (requested !== undefined && requested !== clientId)) {
    throw new ForbiddenException('Access to this client layout is forbidden');
  }
  return clientId;
};

export const readNodeScope = (user: AuthenticatedUser, requested?: string) => {
  if (platformRoles.some((role) => user.roles.includes(role))) {
    return { clientId: requested, unitIds: undefined };
  }
  if (!clientRoles.some((role) => user.roles.includes(role))) {
    throw new ForbiddenException('Layout access required');
  }
  const clientId = ownClient(user, requested);
  if (user.roles.includes('client_admin') || user.roles.includes('client_technician')) {
    return { clientId, unitIds: undefined };
  }
  const unitIds = Array.isArray(user.unitIds) ? user.unitIds : [];
  return {
    clientId,
    unitIds: new Set(
      unitIds.filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase()),
    ),
  };
};

export const writeNodeScope = (user: AuthenticatedUser, requested?: string) => {
  if (user.roles.includes('platform_admin')) return requested;
  if (user.roles.includes('client_admin')) return ownClient(user, requested);
  throw new ForbiddenException('Layout management access required');
};
