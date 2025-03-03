import { createClient } from 'redis';

export type RedisClient = ReturnType<typeof createClient>;

let _client: RedisClient | null = null;
let _subscriber: RedisClient | null = null;
let _publisher: RedisClient | null = null;

function makeClient(): RedisClient {
  return createClient({
    socket: {
      host: process.env.REDIS_HOST || 'localhost',
      port: parseInt(process.env.REDIS_PORT || '6379'),
    },
    password: process.env.REDIS_PASSWORD || undefined,
  });
}

export async function getRedis(): Promise<RedisClient> {
  if (!_client) {
    _client = makeClient();
    await _client.connect();
  }
  return _client;
}

export async function getSubscriber(): Promise<RedisClient> {
  if (!_subscriber) {
    _subscriber = makeClient();
    await _subscriber.connect();
  }
  return _subscriber;
}

export async function getPublisher(): Promise<RedisClient> {
  if (!_publisher) {
    _publisher = makeClient();
    await _publisher.connect();
  }
  return _publisher;
}

export async function closeRedis(): Promise<void> {
  if (_client) { await _client.quit(); _client = null; }
  if (_subscriber) { await _subscriber.quit(); _subscriber = null; }
  if (_publisher) { await _publisher.quit(); _publisher = null; }
}
