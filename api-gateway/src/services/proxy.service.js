import http from "http";
import https from "https";
import axios from "axios";
import { logger } from "../config/logger.js";
import { CircuitBreakerState, config } from "../config/root.js";
import { GatewayTimeoutError, ServiceUnavailableError } from "../utils/error.js";

const httpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 5000,
    maxFreeSockets: 1000,
    timeout: 30000,
});

const httpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 5000,
    maxFreeSockets: 1000,
    timeout: 30000,
});

const HOP_BY_HOP_REQ_HEADERS = new Set([
    'host',
    'content-length',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'upgrade',
    'proxy-connection',
    'te',
    'trailer',
]);

const EXCLUDE_RES_HEADERS = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'host',
    'content-length',
    'content-encoding',
]);

export class CircuitBreaker {
    constructor(serviceName, threshold = config.CIRCUIT_BREAKER_THRESHOLD, timeout = config.CIRCUIT_BREAKER_TIMEOUT) {
        this.serviceName = serviceName;
        this.failureCount = 0;
        this.threshold = threshold;
        this.timeout = timeout;
        this.state = CircuitBreakerState.CLOSED;
        this.nextAttempt = Date.now();
        this.halfOpenProbeInFlight = false;
    }

    async execute(request) {
        if (this.state === CircuitBreakerState.OPEN) {
            if (Date.now() < this.nextAttempt) {
                throw new ServiceUnavailableError(
                    `Service ${this.serviceName} is temporarily unavailable. Circuit breaker is OPEN.`
                );
            }
            this.state = CircuitBreakerState.HALF_OPEN;
            this.halfOpenProbeInFlight = true;
            logger.info(`Circuit breaker HALF_OPEN for ${this.serviceName}`);
        } else if (this.state === CircuitBreakerState.HALF_OPEN && this.halfOpenProbeInFlight) {
            throw new ServiceUnavailableError(
                `Service ${this.serviceName} is recovering. Probe request in flight.`
            );
        }

        try {
            const response = await request();
            this.onSuccess();
            return response;
        } catch (err) {
            const isClientCanceled = err.code === 'ERR_CANCELED' || err.name === 'CanceledError' || axios.isCancel(err);
            if (!isClientCanceled) {
                this.onFailure();
            } else if (this.state === CircuitBreakerState.HALF_OPEN) {
                this.halfOpenProbeInFlight = false;
            }
            throw err;
        }
    }

    onSuccess() {
        this.failureCount = 0;
        this.halfOpenProbeInFlight = false;
        if (this.state === CircuitBreakerState.HALF_OPEN) {
            this.state = CircuitBreakerState.CLOSED;
            logger.info(`Circuit breaker CLOSED for ${this.serviceName}`);
        }
    }

    onFailure() {
        this.halfOpenProbeInFlight = false;
        this.failureCount++;
        if (this.state === CircuitBreakerState.HALF_OPEN || this.failureCount >= this.threshold) {
            this.state = CircuitBreakerState.OPEN;
            this.nextAttempt = Date.now() + this.timeout;
            logger.error(
                `Circuit breaker OPEN for ${this.serviceName}. Next attempt at ${new Date(this.nextAttempt).toISOString()}`
            );
        }
    }

    getState() {
        return {
            service: this.serviceName,
            state: this.state,
            failureCount: this.failureCount,
            nextAttempt: this.state === CircuitBreakerState.OPEN ? new Date(this.nextAttempt).toISOString() : null,
        };
    }
}

export const circuitBreakers = {
    userService: new CircuitBreaker('user-service'),
    adminService: new CircuitBreaker('admin-service'),
    searchService: new CircuitBreaker('search-service'),
    inventoryService: new CircuitBreaker('inventory-service'),
    bookingService: new CircuitBreaker('booking-service'),
    paymentService: new CircuitBreaker('payment-service'),
};



export async function forwardRequest(serviceUrl, path, method, data, headers, circuitBreaker, rawBody = null, signal = null) {
    const url = `${serviceUrl}${path}`;
    logger.debug(`Proxying to: ${method} ${url}`);

    const forwardedHeaders = {};
    for (const [key, value] of Object.entries(headers || {})) {
        if (!HOP_BY_HOP_REQ_HEADERS.has(key.toLowerCase()) && value !== undefined) {
            forwardedHeaders[key] = value;
        }
    }
    forwardedHeaders['x-internal-service-key'] = config.INTERNAL_SERVICE_KEY;

    const requestConfig = {
        method,
        url,
        timeout: config.SERVICE_TIMEOUT_MS,
        headers: forwardedHeaders,
        httpAgent,
        httpsAgent,
        validateStatus: () => true,
        maxRedirects: 5,
    };

    if (signal) {
        requestConfig.signal = signal;
    }

    if (method !== 'GET' && method !== 'DELETE') {
        if (rawBody && Buffer.isBuffer(rawBody)) {
            requestConfig.data = rawBody;
        } else if (data !== undefined) {
            requestConfig.data = data;
        }
    }

    try {
        const response = await circuitBreaker.execute(async () => {
            const res = await axios(requestConfig);
            if (res.status >= 500) {
                const err = new Error(`Upstream ${serviceUrl} returned HTTP ${res.status}`);
                err.isUpstream5xx = true;
                err.response = res;
                throw err;
            }
            return res;
        });

        logger.debug(`Response from ${url}:`, {
            status: response.status,
            statusText: response.statusText,
        });

        return {
            status: response.status,
            data: response.data,
            headers: response.headers,
        };
    } catch (err) {
        if (err.isUpstream5xx && err.response) {
            logger.error(`Upstream 5xx from ${serviceUrl}:`, {
                status: err.response.status,
                url,
                method,
            });
            return {
                status: err.response.status,
                data: err.response.data,
                headers: err.response.headers,
            };
        }

        if (err.code === 'ERR_CANCELED' || err.name === 'CanceledError' || axios.isCancel(err)) {
            logger.debug(`Client aborted request to ${url}`);
            return null;
        }

        logger.error(`Error forwarding to ${serviceUrl}:`, {
            message: err.message,
            code: err.code,
            url: url,
            method: method,
            timeout: config.SERVICE_TIMEOUT_MS,
        });

        if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
            throw new GatewayTimeoutError(`Request to ${serviceUrl} timed out after ${config.SERVICE_TIMEOUT_MS}ms`);
        }

        if (err.code === 'ECONNREFUSED') {
            throw new ServiceUnavailableError(`Cannot connect to ${serviceUrl}. Service may be down.`);
        }

        if (err instanceof ServiceUnavailableError) {
            throw err;
        }

        logger.error(`Network error while calling ${serviceUrl}:`, err.message);
        throw new ServiceUnavailableError(`Service temporarily unavailable: ${err.message}`);
    }
}

export function createProxy(serviceName, serviceUrl, options = { stripPrefix: true }) {
    const circuitBreaker = circuitBreakers[serviceName];

    if (!circuitBreaker) {
        throw new Error(`No circuit breaker found for service: ${serviceName}`);
    }

    return async (req, res, next) => {
        const controller = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) {
                controller.abort();
            }
        };
        req.on('close', onClose);

        try {
            let servicePath;
            if (options.stripPrefix) {
                const baseSegments = req.baseUrl ? req.baseUrl.split('/').filter(Boolean).length : 0;
                if (baseSegments > 1) {
                    servicePath = req.path;
                } else {
                    const pathParts = req.path.split('/').filter(Boolean);
                    servicePath = '/' + pathParts.slice(1).join('/');
                }
            } else {
                servicePath = req.path;
            }

            if (!servicePath.startsWith('/')) {
                servicePath = '/' + servicePath;
            }

            const queryString = req.url.includes('?') ? req.url.substring(req.url.indexOf('?')) : '';
            const fullTargetUrlPath = servicePath + queryString;

            const result = await forwardRequest(
                serviceUrl,
                fullTargetUrlPath,
                req.method,
                req.body,
                req.headers,
                circuitBreaker,
                req.rawBody,
                controller.signal
            );

            if (!result || res.writableEnded) {
                return;
            }

            Object.keys(result.headers || {}).forEach((key) => {
                if (!EXCLUDE_RES_HEADERS.has(key.toLowerCase())) {
                    res.setHeader(key, result.headers[key]);
                }
            });

            if (result.status === 204 || result.status === 304) {
                return res.status(result.status).end();
            }

            if (Buffer.isBuffer(result.data) || typeof result.data === 'string') {
                return res.status(result.status).send(result.data);
            }

            return res.status(result.status).json(result.data);
        } catch (err) {
            if (!res.headersSent) {
                next(err);
            }
        } finally {
            req.off('close', onClose);
        }
    };
}


export function getCircuitBreakerStatus() {
    return Object.values(circuitBreakers).map((cb) => cb.getState());
}
