import {
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import type { mongo } from 'mongoose';
import { randomUUID } from 'node:crypto';
import { Database } from '../database/database';
import { EventPublisher } from '../shared/event-publisher';
import { correlationContext } from '../shared/request-context';

type AuditRecorded = {
  actor: string;
  clientId: string | null;
  action: string;
  target: { type: string; id: string };
  outcome: 'succeeded' | 'failed' | 'denied';
  correlationId: string;
  changedFields: string[];
};

type AuditEntry = Omit<AuditRecorded, 'actor' | 'target' | 'correlationId'> & {
  actor?: string;
  target: { type: string; id?: string };
};

type PendingAudit = { _id: string; occurredAt: Date; data: AuditRecorded; leaseUntil?: Date };
const correlationPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const identifier = /^(?:[a-f0-9]{24}|[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;

@Injectable()
export class PropertyAudit implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PropertyAudit.name);
  private opening?: Promise<mongo.Collection<PendingAudit>>;
  private timer?: NodeJS.Timeout;
  private publishing?: Promise<void>;

  constructor(
    private readonly database: Database,
    private readonly publisher: EventPublisher,
  ) {}

  onApplicationBootstrap() {
    this.timer = setInterval(() => {
      this.publishing ??= this.publish()
        .catch(() => this.logger.error('Could not publish pending property audit events'))
        .finally(() => {
          this.publishing = undefined;
        });
    }, 1_000).unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async record(entries: AuditEntry[]) {
    if (!entries.length) return;
    const collection = await this.collection();
    const trace = correlationContext.getStore();
    const correlationId = trace && correlationPattern.test(trace) ? trace : randomUUID();
    const occurredAt = new Date();
    await collection.insertMany(
      entries.map(({ actor, clientId, action, target, outcome, changedFields }) => {
        const id = randomUUID();
        return {
          _id: id,
          occurredAt,
          data: {
            actor: actor && isUUID(actor) ? actor.toLowerCase() : 'system',
            clientId: clientId && isUUID(clientId) ? clientId.toLowerCase() : null,
            action,
            outcome,
            correlationId,
            changedFields,
            target: {
              type: target.type,
              id: target.id && identifier.test(target.id) ? target.id.toLowerCase() : id,
            },
          },
        };
      }),
    );
  }

  private collection() {
    this.opening ??= this.database
      .connect()
      .then(async (connection) => {
        const collection = connection
          .getClient()
          .db()
          .collection<PendingAudit>('property_audit_outbox');
        await collection.createIndex({ occurredAt: 1 });
        return collection;
      })
      .catch((error: unknown) => {
        this.opening = undefined;
        throw error;
      });
    return this.opening;
  }

  private async publish() {
    const collection = await this.collection();
    for (let count = 0; this.timer && count < 50; count += 1) {
      const now = new Date();
      const leaseUntil = new Date(now.getTime() + 60_000);
      const row = await collection.findOneAndUpdate(
        { $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now } }] },
        { $set: { leaseUntil } },
        { returnDocument: 'after', sort: { occurredAt: 1, _id: 1 } },
      );
      if (!row) break;
      await this.publisher.publish({
        type: 'AuditRecorded',
        version: 1,
        eventId: row._id,
        occurredAt: row.occurredAt.toISOString(),
        data: row.data,
      });
      await collection.deleteOne({ _id: row._id, leaseUntil });
    }
  }
}
