# Distributed Railway Ticket Booking System

A high-concurrency, event-driven railway ticket reservation backend inspired by IRCTC's Tatkal booking architecture. Built with **8 decoupled Node.js/Express microservices**, **PostgreSQL (database-per-service via Prisma)**, **Redis**, **Apache Kafka**, **Elasticsearch**, **Nginx**, and **Docker Compose**.

---

## Table of Contents

- [System Architecture](#system-architecture)
- [Engineering Decisions & System Design](#engineering-decisions--system-design)
- [Microservices Overview](#microservices-overview)
- [API Endpoints Reference](#api-endpoints-reference)
- [Event-Driven Architecture (Kafka Topics)](#event-driven-architecture-kafka-topics)
- [Tech Stack](#tech-stack)
- [Getting Started](#getting-started)

---

## System Architecture

```mermaid
flowchart TB
    Client["Client / Browser"] --> Nginx["Nginx Reverse Proxy\n(least_conn LB + IP Flood/Conn Limit)"]
    Nginx --> GW["API Gateway (:4000)\nJWT Auth | 3-Tier Rate Limiter | Tatkal Waiting Room | Circuit Breakers"]

    GW --> US["User Service (:8080)"]
    GW --> AD["Admin Service (:6123)"]
    GW --> SS["Search Service (:4002)"]
    GW --> IS["Inventory Service (:4005)"]
    GW --> BS["Booking Service (:4008)"]
    GW --> PS["Payment Service (:4011)"]

    BS <-->|"Internal HTTP (x-internal-service-key)"| IS
    BS <-->|"Internal HTTP (x-internal-service-key)"| PS

    US & AD & IS & BS & PS <--> PG[("PostgreSQL 15\n(Isolated DB per Service)")]
    GW & US & IS & BS <--> Redis[("Redis Stack\n(Locks, Waiting Room, Rate Limit, Cache)")]
    SS <--> ES[("Elasticsearch 8\n(Train & Station Search)")]

    US & AD & IS & BS & PS <--> Kafka(("Apache Kafka\n+ Dead Letter Queues"))
    Kafka --> NS["Notification Service (:4004)"]
    NS --> SG["SendGrid Email API"]
```

### Booking Saga & Compensation Flow

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant GW as API Gateway
    participant BS as Booking Service
    participant IS as Inventory Service
    participant PS as Payment Service
    participant K as Kafka
    participant NS as Notification Service

    C->>GW: POST /api/bookings/bookings (JWT + x-admission-token)
    GW->>BS: Forward booking request (x-user-id, x-internal-service-key)
    BS->>BS: Acquire Redis Lua multi-seat lock + Create SagaLog (PENDING)
    BS->>IS: POST /seats/lock (Segment-based FOR UPDATE NOWAIT)
    IS-->>BS: Seats held (SEATS_HELD)
    BS->>PS: POST /orders (Create Razorpay order + PaymentAuditLog)
    PS-->>BS: Order created (PAYMENT_PENDING)
    BS-->>C: Return order details for checkout

    alt Payment Succeeds (Verify or Webhook)
        C->>GW: POST /api/bookings/:bookingId/verify-payment
        GW->>BS: Verify payment & CAS-claim CONFIRMING state
        BS->>IS: POST /seats/confirm
        BS->>K: Publish booking.confirmed
        K->>NS: Dispatch confirmation email via SendGrid
    else Payment Fails / Timeout
        PS->>K: Publish payment.failed
        K->>BS: Trigger Saga rollbackAll() in reverse order
        BS->>IS: POST /seats/unlock (Compensating action)
        BS->>K: Publish booking.failed
        K->>NS: Dispatch failure email via SendGrid
    end
```

---

## Engineering Decisions & System Design

### 1. Preventing Double-Booking Under High Concurrency
A railway booking system must guarantee **zero double-bookings** even when thousands of users target the same train and coach simultaneously:
- **Atomic Redis Lua Multi-Seat Locking:** Before touching PostgreSQL, `booking-service` executes a custom Redis Lua script (`SET NX EX` across all requested seat keys). If any seat in the group fails to lock, the script atomically rolls back all acquired locks in the same call. Lock release is also owner-verified in Lua.
- **Segment-Based Seat Allocation:** Models real-world partial-route journeys (`fromSeq` -> `toSeq` on `SeatSegmentLock`). A seat is only blocked if an incoming journey overlaps an existing segment (`fromSeq < existing.toSeq AND toSeq > existing.fromSeq`), allowing different passengers to book non-overlapping legs of the same seat.
- **Hybrid Database Concurrency Control:**
  - **Booking Service:** Uses Compare-and-Swap (CAS) optimistic locking (`version` column check + increment) wrapped in `retryOnConflict` with exponential backoff and random jitter.
  - **Inventory Service:** Uses pessimistic row-level locking (`SELECT ... FOR UPDATE NOWAIT`) so contending transactions fail fast instead of deadlocking, with automatic retries on PostgreSQL serialization/lock errors (`P2034`).

### 2. Traffic Shaping: Tatkal Virtual Waiting Room & 3-Tier Rate Limiting
During peak booking windows ("Tatkal" hours), unrestricted traffic would overwhelm downstream databases:
- **FIFO Virtual Waiting Room (`waitingRoom.middleware.js`):** Uses Redis sorted sets (`ZADD` with timestamp score) to queue users fairly. A single admission worker is elected via Redis distributed lock (`SET NX PX`), verifies client liveness heartbeats (30s TTL), and issues **HMAC-SHA256 signed one-time admission tokens** (`x-admission-token`) verified with `crypto.timingSafeEqual` and `jti` replay protection (`SET NX EX`).
- **Thundering-Herd Prevention:** Queue polling intervals adapt dynamically by queue depth (2s / 5s / 10s) with ±15% random jitter.
- **3-Tier Token-Bucket Rate Limiter:** Enforces independent IP, User, and 13 endpoint-specific buckets across automatic **Normal vs. Tatkal** IST time windows, with per-endpoint **fail-open** (search) vs. **fail-closed** (booking submit, payment, seat lock) policies if Redis is unavailable.

### 3. Fault-Tolerant Event Processing & Payment Integrity
- **Orchestrated Saga with Persistent `SagaLog`:** Every saga step (`HOLD_SEATS` -> `CREATE_PAYMENT` -> `CONFIRM_SEATS`) is persisted. On failure, `rollbackAll()` executes compensating actions in reverse chronological order with idempotent compensation keys.
- **Kafka Dead Letter Queues (`withDLQ`):** Consumers wrap handlers in a reusable DLQ utility that retries failed messages up to `DLQ_MAX_RETRIES` (3) before routing them to service-specific DLQ topics (`dlq.search-service`, `dlq.inventory-service`, `dlq.notification-service`) with original topic, partition, offset, and error headers preserved.
- **Pluggable Payment Gateway & Audit Trail:** `payment-service` uses a Strategy/Factory pattern (`BaseGateway` -> `RazorpayGateway`), supports both client-side verification and asynchronous Razorpay webhooks with `crypto.timingSafeEqual`, enforces idempotency on orders and partial/full refunds, and logs every state transition in `PaymentAuditLog`.

### 4. Security & Resilience Hardening
- **JWT Refresh Token Rotation with Reuse Detection:** Refresh tokens carry a `jti` tracked in PostgreSQL and Redis. If a previously rotated refresh token is replayed, the system treats it as token theft and immediately revokes all active user sessions.
- **Layered Registration Auth:** Combines Redis-backed SVG CAPTCHAs, rate-limited 6-digit OTPs stored as **HMAC-SHA256 hashes** (never plaintext), and brute-force attempt caps.
- **API Gateway Circuit Breakers & Service Isolation:** Downstream proxy calls are guarded by circuit breakers (inspectable at `/api/gateway/circuit-breakers`), and internal service endpoints require `x-internal-service-key`.

---

## Microservices Overview

| Service | Port | Database / Store | Core Responsibility |
| :--- | :--- | :--- | :--- |
| **API Gateway** (`api-gateway`) | `4000` | Redis | Reverse proxy, JWT auth, RBAC, 3-tier rate limiting, Tatkal waiting room, circuit breakers |
| **User Service** (`user-service`) | `8080` | PostgreSQL (`postgresDB`), Redis | Registration, SVG CAPTCHA, HMAC OTPs, JWT access/refresh rotation, profiles |
| **Admin Service** (`admine-pannel`) | `6123` | PostgreSQL (`admin_service_database`) | Station, train, route, and schedule management; schedule cancellation cascades |
| **Search Service** (`search-service`) | `4002` | Elasticsearch 8 | Train search, station autocomplete (completion suggester + edge n-gram + fuzzy fallback) |
| **Inventory Service** (`inventory-service`) | `4005` | PostgreSQL (`inventory_service_database`) | Segment-based seat locking, `FOR UPDATE NOWAIT`, real-time availability aggregates |
| **Booking Service** (`booking-service`) | `4008` | PostgreSQL (`booking_service_database`), Redis | Saga orchestration, Redis Lua locks, CAS booking lifecycle, idempotency |
| **Payment Service** (`payment-service`) | `4011` | PostgreSQL (`payment_service_database`) | Razorpay orders, webhook/signature verification, `PaymentAuditLog`, idempotent refunds |
| **Notification Service** (`notification-service`) | `4004` | Kafka Worker + SendGrid | Event-driven HTML emails (OTP, welcome, booking confirmed/failed/cancelled) |

---

## API Endpoints Reference

All public and client-facing endpoints are routed through the **API Gateway** (`http://localhost:4000`) or **Nginx** (`http://localhost:80`).

### Gateway & Observability
| Method | Endpoint | Access | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | API Gateway health check |
| `GET` | `/api/gateway/health` | Public | `/api` router health check |
| `GET` | `/api/gateway/circuit-breakers` | Public | Live circuit breaker state for all downstream microservices |

### Authentication & Users (`/api/users`)
| Method | Endpoint | Access | Rate Limit / Notes | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/users/auth/captcha` | Public | `captcha` (IP) | Generate SVG CAPTCHA challenge |
| `POST` | `/api/users/auth/send-otp` | Public | `otpSend` (Email/IP) | Validate CAPTCHA and dispatch HMAC-hashed OTP email |
| `POST` | `/api/users/auth/verify-otp` | Public | `otpVerify` (Email/IP) | Verify OTP and complete user registration |
| `POST` | `/api/users/auth/login` | Public | `login` (Email/IP) | Authenticate user and issue JWT access + refresh tokens |
| `POST` | `/api/users/auth/refresh` | Public | `tokenRefresh` (IP) | Rotate refresh token with `jti` reuse detection |
| `GET` | `/api/users/user/profile` | JWT | `combinedRateLimit` | Fetch authenticated user profile (Redis-cached) |

### Search (`/api/search`)
| Method | Endpoint | Access | Rate Limit / Notes | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/search/trains` | Public | `searchTrains` (IP) | Search trains by origin, destination, and travel date |
| `GET` | `/api/search/autocomplete` | Public | `searchAutocomplete` (IP) | Fast station autocomplete with fuzzy fallback |

### Inventory (`/api/inventory`)
| Method | Endpoint | Access | Rate Limit / Notes | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/inventory/schedules/:scheduleId/availability` | Public | `availabilityCheck` (IP) | Check available seats for a schedule |
| `GET` | `/api/inventory/schedules/:scheduleId/seats` | JWT | `combinedRateLimit` | Retrieve detailed seat map for a schedule |

### Bookings & Tatkal Waiting Room (`/api/bookings`)
| Method | Endpoint | Access | Rate Limit / Notes | Description |
| :--- | :--- | :--- | :--- | :--- |
| `GET` | `/api/bookings/queue-status` | JWT | Gateway-handled | Poll Tatkal waiting room position or retrieve admission token |
| `POST` | `/api/bookings/bookings` | JWT + Admission Token (Tatkal) | `bookingSubmit` | Start booking Saga (seat lock + payment order creation) |
| `GET` | `/api/bookings/bookings` | JWT | `combinedRateLimit` | List bookings for the authenticated user |
| `GET` | `/api/bookings/:bookingId` | JWT | `combinedRateLimit` | Get booking details and current Saga status |
| `POST` | `/api/bookings/:bookingId/verify-payment` | JWT | `combinedRateLimit` | Verify Razorpay payment signature and confirm seats |
| `POST` | `/api/bookings/:bookingId/cancel` | JWT | `combinedRateLimit` | Cancel booking, release seat segments, and trigger refund |

### Payments (`/api/payments`)
| Method | Endpoint | Access | Notes | Description |
| :--- | :--- | :--- | :--- | :--- |
| `POST` | `/api/payments/webhook/razorpay` | Public | Raw body HMAC-SHA256 | Handle Razorpay `payment.captured`, `payment.failed`, and `refund.*` events |

### Admin Operations (`/api/admins`)
*All admin endpoints require `JWT` + `ADMIN` role.*

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/admins/stations/station` | Create a railway station |
| `GET` | `/api/admins/stations/station` | List/search stations |
| `GET` | `/api/admins/stations/station/:stationId` | Get station by ID |
| `POST` | `/api/admins/trains/train` | Create a train and its coach/seat layout |
| `GET` | `/api/admins/trains/train` | List all trains |
| `GET` | `/api/admins/trains/train/:trainId` | Get train by ID |
| `POST` | `/api/admins/trains/route` | Define an ordered station route |
| `POST` | `/api/admins/schedules/schedule` | Create a schedule (triggers inventory & search sync) |
| `GET` | `/api/admins/schedules/schedule` | List schedules |
| `PUT` | `/api/admins/schedules/schedule/:scheduleId` | Cancel a schedule (cascades to inventory & active bookings/refunds) |

---

## Event-Driven Architecture (Kafka Topics)

| Topic | Producer | Consumer(s) | Purpose |
| :--- | :--- | :--- | :--- |
| `admin.station-created` | `admine-pannel` | `search-service` | Index new stations into Elasticsearch |
| `admin.train-created` | `admine-pannel` | `search-service` | Index new trains into Elasticsearch |
| `admin.route-created` | `admine-pannel` | `search-service` | Sync route data for train search |
| `admin.schedule-created` | `admine-pannel` | `search-service`, `inventory-service` | Initialize seat inventory & search availability |
| `admin.schedule-cancelled` | `admine-pannel` | `search-service`, `inventory-service`, `booking-service` | Cascade schedule cancellation & auto-refund bookings |
| `inventory.seat-availability-updated` | `inventory-service` | `search-service` | Keep search seat counts eventually consistent |
| `payment.success` / `payment.failed` | `payment-service` | `booking-service` | Drive async Saga confirmation or rollback |
| `booking.confirmed` / `booking.failed` / `booking.cancelled` | `booking-service` | `notification-service` | Trigger transactional booking emails |
| `notification.otp-email` / `notification.welcome-email` | `user-service` | `notification-service` | Dispatch OTP and onboarding emails |
| `dlq.*` (`search-service`, `inventory-service`, `notification-service`) | Consumers (`withDLQ`) | Dead Letter Queue | Store poison-pill messages after 3 failed retries |

---

## Tech Stack

- **Runtime & Framework:** Node.js, Express.js (v5)
- **Databases & ORM:** PostgreSQL 15, Prisma ORM (with `@prisma/adapter-pg`)
- **Caching, Locking & Rate Limiting:** Redis Stack (`ioredis`, custom Lua scripts)
- **Event Streaming:** Apache Kafka (`kafkajs`), ZooKeeper
- **Search Engine:** Elasticsearch 8
- **Payments & Notifications:** Razorpay, SendGrid
- **Security & Auth:** JWT (Access + Refresh Rotation), `bcrypt`, `svg-captcha`, HMAC-SHA256 (`crypto.timingSafeEqual`), Helmet, CORS
- **Infrastructure & Observability:** Nginx, Docker, Docker Compose, Winston structured logging, Kibana, Kafka UI, pgAdmin

---

## Getting Started

### Prerequisites
- Docker & Docker Compose
- Node.js 20+ (if running services outside Docker)

### 1. Configure Environment Variables
Create a `.env` file in the project root with the following variables:

```env
# PostgreSQL & pgAdmin
POSTGRES_USER=postgres
POSTGRES_PASSWORD=your_postgres_password
POSTGRES_DB=postgresDB
POSTGRES_PORT=5432
PGADMIN_EMAIL=admin@example.com
PGADMIN_PASSWORD=your_pgadmin_password
PGADMIN_PORT=5050

# Redis
REDIS_PASSWORD=your_redis_password
REDIS_PORT=6379
REDIS_INSIGHT_PORT=8001

# Kafka & Elasticsearch
ZOOKEEPER_PORT=2181
KAFKA_PORT=9093
KAFKA_UI_PORT=8085
ELASTICSEARCH_PORT=9200
KIBANA_PORT=5601

# Service Ports
API_GATEWAY_PORT=4000
USER_SERVICE_PORT=8080
ADMIN_SERVICE_PORT=6123
SEARCH_SERVICE_PORT=4002
NOTIFICATION_SERVICE_PORT=4004
INVENTORY_SERVICE_PORT=4005
BOOKING_SERVICE_PORT=4008
PAYMENT_SERVICE_PORT=4011

# Security & Secrets
JWT_ACCESS_SECRET=your_jwt_access_secret
JWT_REFRESH_SECRET=your_jwt_refresh_secret
INTERNAL_SERVICE_KEY=your_internal_service_key
WAITING_ROOM_SECRET=your_waiting_room_hmac_secret

# SendGrid & Razorpay
SENDGRID_API_KEY=your_sendgrid_api_key
MAIL_SEND=no-reply@yourdomain.com
FRONTEND_URL=http://localhost:3000
PAYMENT_GATEWAY=razorpay
RAZORPAY_KEY_ID=your_razorpay_key_id
RAZORPAY_KEY_SECRET=your_razorpay_key_secret
RAZORPAY_WEBHOOK_SECRET=your_razorpay_webhook_secret
```

### 2. Start All Services with Docker Compose

```bash
# Start core infrastructure and all 8 microservices
docker compose up --build -d

# Optional: include debug UIs (pgAdmin, Kafka UI, Kibana)
docker compose --profile debug up -d
```

Once healthy:
- **API Gateway:** `http://localhost:4000/health`
- **Circuit Breakers:** `http://localhost:4000/api/gateway/circuit-breakers`
- **RedisInsight:** `http://localhost:8001`
- **Kafka UI (debug profile):** `http://localhost:8085`
- **Kibana (debug profile):** `http://localhost:5601`
- **pgAdmin (debug profile):** `http://localhost:5050`
