import { logger } from "../config/logger.js";
import { failOpen, getActiveMode, tiers } from "../config/RateLimit.config.js";
import { RedisKey } from "../config/Redis/key.js";
import { consume } from "../lib/tokenBucket.js";
import { ServiceUnavailableError, TooManyRequestsError } from "../utils/error.js";

export const setHeader = (res,capacity,remaining,retryAfter)=>{
    res.setHeader('X-RateLimiting-Limit',capacity);
    res.setHeader('X-RateLimit-Remaining',Math.max(0,remaining));
    if(retryAfter>0) res.setHeader('Retry-After',retryAfter);
}

export const ipRateLimit = () => {
    return async (req, res, next) => {
        const mode = getActiveMode();
        const { capacity, refillPerSec } = tiers.ip[mode];
        const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';

        const result = await consume(RedisKey.ipRateLimit(mode, ip), capacity, refillPerSec, {
            failOpen: failOpen.default,
        });
        setHeader(res, capacity, result.remaining, result.retryAfter);
        if (!result.allowed) {
            logger.warn(`IP rate limit exceeded ip=${ip} mode=${mode}`);
            return next(
                new TooManyRequestsError(
                    `Too many requests. Please try again in ${result.retryAfter} seconds`,
                    result.retryAfter
                )
            );
        }
        next();
    };
};

export const userRateLimit = () => {
    return async (req, res, next) => {
        if (!req.user || !req.user.id) return next();

        const mode = getActiveMode();
        const { capacity, refillPerSec } = tiers.user[mode];
        const result = await consume(RedisKey.userRateLimit(mode, req.user.id), capacity, refillPerSec, {
            failOpen: failOpen.default,
        });
        setHeader(res, capacity, result.remaining, result.retryAfter);

        if (!result.allowed) {
            logger.warn(`User rate limit exceeded user=${req.user.id} mode=${mode}`);
            return next(
                new TooManyRequestsError(
                    `Too many requests. Please try again in ${result.retryAfter} seconds`,
                    result.retryAfter
                )
            );
        }
        next();
    };
};

export const endpointRateLimit = (tierName,keyFn)=>{
    const tierConfig = tiers.endpoint[tierName];
    if(!tierConfig){
        throw new Error(`Unknown rate Limit tier: ${tierName}`)
    }
    const shouldFailOpen = failOpen[tierName] !== undefined ? failOpen[tierName]: failOpen.default;

    return async(req,res,next)=>{
        const partitionKey = keyFn? keyFn(req):req.ip;
        const result = await consume(RedisKey.endPointRateLimit(tierName,partitionKey),tierConfig.capacity,tierConfig.refillPerSec,{
            failOpen: shouldFailOpen,
        });

        setHeader(res,tierConfig.capacity,result.remaining,result.retryAfter);

        if(!result.allowed){
            logger.warn(`Endpoint rate limit exceeded tier=${tierName} key=${partitionKey}`);

            if(result.degraded && !shouldFailOpen){
                return next(new ServiceUnavailableError('Booking system temporarily busy. Please retry shortly.'))
            }

            return next(
                new TooManyRequestsError(
                    `Too many requests to this endpoint. Please try again in ${result.retryAfter} seconds`,
                    result.retryAfter
                )
            );
        }
        next();
    }
}


export const combinedRateLimit =({ endpointTier, endpointKeyFn } = {}) =>{
    const endpointConfig = endpointTier ? tiers.endpoint[endpointTier] : null;
    if (endpointTier && !endpointConfig) {
        throw new Error(`Unknown rate Limit tier: ${endpointTier}`);
    }
    const endpointFailOpen = endpointTier
        ? (failOpen[endpointTier] !== undefined ? failOpen[endpointTier] : failOpen.default)
        : failOpen.default;

    return async (req, res, next) => {
        try {
            const mode = getActiveMode();
            const ip = req.ip || req.connection?.remoteAddress || '127.0.0.1';
            const ipTier = tiers.ip[mode];

            const checks = [
                consume(RedisKey.ipRateLimit(mode, ip), ipTier.capacity, ipTier.refillPerSec, {
                    failOpen: failOpen.default,
                }).then((result) => ({ type: 'ip', capacity: ipTier.capacity, key: ip, mode, failOpen: failOpen.default, result })),
            ];

            if (req.user && req.user.id) {
                const userTier = tiers.user[mode];
                checks.push(
                    consume(RedisKey.userRateLimit(mode, req.user.id), userTier.capacity, userTier.refillPerSec, {
                        failOpen: failOpen.default,
                    }).then((result) => ({ type: 'user', capacity: userTier.capacity, key: req.user.id, mode, failOpen: failOpen.default, result }))
                );
            }

            if (endpointConfig) {
                const partitionKey = endpointKeyFn ? endpointKeyFn(req) : req.ip;
                checks.push(
                    consume(RedisKey.endPointRateLimit(endpointTier, partitionKey), endpointConfig.capacity, endpointConfig.refillPerSec, {
                        failOpen: endpointFailOpen,
                    }).then((result) => ({ type: 'endpoint', capacity: endpointConfig.capacity, key: partitionKey, failOpen: endpointFailOpen, result }))
                );
            }

            const results = await Promise.all(checks);
            const blocked = results.find((entry) => !entry.result.allowed);

            if (blocked) {
                setHeader(res, blocked.capacity, blocked.result.remaining, blocked.result.retryAfter);

                if (blocked.type === 'ip') {
                    logger.warn(`IP rate limit exceeded ip=${blocked.key} mode=${blocked.mode}`);
                    return next(new TooManyRequestsError(`Too many requests. Please try again in ${blocked.result.retryAfter} seconds`, blocked.result.retryAfter));
                }
                if (blocked.type === 'user') {
                    logger.warn(`User rate limit exceeded user=${blocked.key} mode=${blocked.mode}`);
                    return next(new TooManyRequestsError(`Too many requests. Please try again in ${blocked.result.retryAfter} seconds`, blocked.result.retryAfter));
                }

                logger.warn(`Endpoint rate limit exceeded tier=${endpointTier} key=${blocked.key}`);
                if (blocked.result.degraded && !blocked.failOpen) {
                    return next(new ServiceUnavailableError('Booking system temporarily busy. Please retry shortly.'));
                }
                return next(new TooManyRequestsError(`Too many requests to this endpoint. Please try again in ${blocked.result.retryAfter} seconds`, blocked.result.retryAfter));
            }

            const last = results[results.length - 1];
            setHeader(res, last.capacity, last.result.remaining, last.result.retryAfter);
            next();
        } catch (err) {
            next(err);
        }
    };
}