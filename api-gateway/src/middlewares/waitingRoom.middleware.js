import crypto from 'crypto';
import { getActiveMode, waitingRoom as waitingRoomConfig } from '../config/RateLimit.config.js';
import { redis } from '../config/Redis/redis.js';
import { RedisKey } from '../config/Redis/key.js';
import { config } from '../config/root.js';
import { logger } from '../config/logger.js';

const DEFAULT_DEV_SECRET = 'tatkal-waiting-room-secret-key-super-secure';

const getAdmissionSecret = () => {
    const secret = process.env.WAITING_ROOM_SECRET || config.WAITING_ROOM_SECRET;
    if (config.NODE_ENV === 'production' && (!process.env.WAITING_ROOM_SECRET || secret === DEFAULT_DEV_SECRET)) {
        throw new Error('WAITING_ROOM_SECRET must be set to a strong secret in production');
    }
    return secret || DEFAULT_DEV_SECRET;
};

// Fail fast on startup in production if secret is missing/insecure
if (config.NODE_ENV === 'production') {
    getAdmissionSecret();
}

const TOTAL_CACHE_TTL_MS = 1500;
const ALIVE_TTL_SEC = 30;
const queueTotalCache = new Map();

async function getCachedQueueTotal(queueKey) {
    const cached = queueTotalCache.get(queueKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.total;
    }
    const total = await redis.zcard(queueKey);
    queueTotalCache.set(queueKey, { total, expiresAt: Date.now() + TOTAL_CACHE_TTL_MS });
    return total;
}

function getDynamicPollAfterMs(position) {
    let base = 10000;
    if (position < 1000) base = 2000;
    else if (position < 5000) base = 5000;
    // ±15% jitter to prevent synchronized client polling waves
    return Math.round(base * (0.85 + Math.random() * 0.3));
}

export function signToken(payload) {
    const body = JSON.stringify(payload);
    const sig = crypto.createHmac('sha256', getAdmissionSecret()).update(body).digest('hex');
    return Buffer.from(`${body}.${sig}`).toString('base64url');
}

export function verifyToken(token) {
    if (!token || typeof token !== 'string') return null;
    try {
        const raw = Buffer.from(token, 'base64url').toString('utf8');
        const lastDotIndex = raw.lastIndexOf('.');
        if (lastDotIndex === -1) return null;

        const body = raw.substring(0, lastDotIndex);
        const sig = raw.substring(lastDotIndex + 1);
        if (!/^[0-9a-f]+$/i.test(sig)) return null;

        const expected = crypto.createHmac('sha256', getAdmissionSecret()).update(body).digest('hex');
        const sigBuf = Buffer.from(sig, 'hex');
        const expectedBuf = Buffer.from(expected, 'hex');
        if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
            return null;
        }

        const payload = JSON.parse(body);
        if (!payload.exp || payload.exp < Date.now()) return null;
        return payload;
    } catch {
        return null;
    }
}

export const waitingRoomMiddleware = ({ queueName = 'booking' } = {}) => {
    return async (req, res, next) => {
        if (getActiveMode() !== 'tatkal') return next();

        const admissionToken = req.headers['x-admission-token'];
        const userId = (req.user?.id ? req.user.id.toString() : null) || req.ip;

        try {
            if (!redis || redis.status !== 'ready') {
                throw new Error('Redis not ready');
            }

            if (admissionToken) {
                const payload = verifyToken(admissionToken);
                if (payload && payload.userId === userId) {
                    if (payload.jti) {
                        const remainingTtlSec = Math.max(1, Math.ceil((payload.exp - Date.now()) / 1000));
                        const consumed = await redis.set(
                            RedisKey.queueUsedToken(payload.jti),
                            '1',
                            'EX',
                            remainingTtlSec,
                            'NX'
                        );
                        if (!consumed) {
                            return res.status(403).json({
                                success: false,
                                status: 'token_used',
                                message: 'Admission token already used. Please re-enter the queue.'
                            });
                        }
                        await redis.del(RedisKey.queueToken(queueName, userId));
                    }
                    return next();
                }
            }

            const queueKey = RedisKey.queueKey(queueName);
            const pipeline = redis.pipeline();
            pipeline.zadd(queueKey, 'NX', Date.now(), userId);
            pipeline.set(RedisKey.queueAlive(queueName, userId), '1', 'EX', ALIVE_TTL_SEC);
            pipeline.zrank(queueKey, userId);

            const results = await pipeline.exec();
            const rank = results?.[2]?.[1];
            const total = await getCachedQueueTotal(queueKey);
            const position = (rank !== null && rank !== undefined ? rank : total) + 1;

            return res.status(202).json({
                status: 'queued',
                position,
                totalInQueue: total,
                pollAfterMs: getDynamicPollAfterMs(position),
                message: 'High demand right now. Hold on to your position -- do not refresh.'
            });
        } catch (error) {
            logger.error(`Waiting room gate error, failing closed: ${error.message}`);
            res.set('Retry-After', '3');
            return res.status(503).json({
                success: false,
                error: 'SERVICE_UNAVAILABLE',
                message: 'Booking queue is temporarily busy. Please retry shortly.'
            });
        }
    };
};

export const waitingRoom = waitingRoomMiddleware;

export const startAdmissionWorker = ({ queueName = 'booking' } = {}) => {
    const queueKey = RedisKey.queueKey(queueName);
    const lockKey = RedisKey.queueLock(queueName);
    const instanceId = crypto.randomUUID();
    const lockTtlMs = Math.max(500, waitingRoomConfig.admissionIntervalMs - 50);

    let stopped = false;
    let timer = null;

    const runTick = async () => {
        if (stopped) return;

        try {
            if (getActiveMode() === 'tatkal' && redis && redis.status === 'ready') {
                const locked = await redis.set(lockKey, instanceId, 'NX', 'PX', lockTtlMs);
                if (locked) {
                    const staleBefore = Date.now() - waitingRoomConfig.queueTtlSec * 1000;
                    await redis.zremrangebyscore(queueKey, '-inf', staleBefore);

                    // zpopmin returns [member1, score1, member2, score2, ...]
                    const batch = await redis.zpopmin(queueKey, waitingRoomConfig.admissionBatchSize);
                    if (batch && batch.length > 0) {
                        const candidateIds = [];
                        const alivePipeline = redis.pipeline();
                        for (let i = 0; i < batch.length; i += 2) {
                            const uid = batch[i];
                            candidateIds.push(uid);
                            alivePipeline.exists(RedisKey.queueAlive(queueName, uid));
                        }

                        const aliveResults = await alivePipeline.exec();
                        const liveUserIds = candidateIds.filter((_, idx) => aliveResults?.[idx]?.[1] === 1);

                        if (liveUserIds.length > 0) {
                            const admitPipeline = redis.pipeline();
                            const exp = Date.now() + waitingRoomConfig.admissionTokenTtlSec * 1000;

                            for (const userId of liveUserIds) {
                                const token = signToken({
                                    userId,
                                    jti: crypto.randomUUID(),
                                    exp,
                                });
                                admitPipeline.set(
                                    RedisKey.queueToken(queueName, userId),
                                    token,
                                    'EX',
                                    waitingRoomConfig.admissionTokenTtlSec
                                );
                                admitPipeline.del(RedisKey.queueAlive(queueName, userId));
                            }

                            await admitPipeline.exec();
                            logger.info(`Waiting room admitted ${liveUserIds.length} live users into ${queueName} (dropped ${candidateIds.length - liveUserIds.length} inactive)`);
                        }
                    }
                }
            }
        } catch (error) {
            logger.error('Admission worker error: ', error);
        } finally {
            if (!stopped) {
                timer = setTimeout(runTick, waitingRoomConfig.admissionIntervalMs);
                timer.unref();
            }
        }
    };

    timer = setTimeout(runTick, waitingRoomConfig.admissionIntervalMs);
    timer.unref();

    return () => {
        stopped = true;
        if (timer) clearTimeout(timer);
    };
};

export const checkAdmissionStatus = async (req, res) => {
    const userId = (req.user?.id ? req.user.id.toString() : null) || req.ip;
    const queueName = req.query?.queue || 'booking';

    try {
        if (!redis || redis.status !== 'ready') {
            res.set('Retry-After', '3');
            return res.status(503).json({
                success: false,
                error: 'Service temporarily unavailable'
            });
        }

        const queueKey = RedisKey.queueKey(queueName);
        const pipeline = redis.pipeline();
        pipeline.get(RedisKey.queueToken(queueName, userId));
        pipeline.zrank(queueKey, userId);
        pipeline.set(RedisKey.queueAlive(queueName, userId), '1', 'EX', ALIVE_TTL_SEC);

        const results = await pipeline.exec();
        const token = results?.[0]?.[1];
        const rank = results?.[1]?.[1];

        if (token) {
            return res.json({
                status: 'admitted',
                admissionToken: token
            });
        }

        if (rank === null || rank === undefined) {
            return res.json({
                status: 'not_queued',
                message: 'No active queue position or token found'
            });
        }

        const total = await getCachedQueueTotal(queueKey);
        const position = rank + 1;
        return res.json({
            status: 'queued',
            position,
            totalInQueue: total,
            pollAfterMs: getDynamicPollAfterMs(position)
        });
    } catch (error) {
        logger.error('Error while checking admission status: ', error);
        return res.status(500).json({
            success: false,
            error: 'Internal server error'
        });
    }
};