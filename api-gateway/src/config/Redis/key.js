export const RedisKey = {
    ipRateLimit: (mode,ip)=> `rl:ip:${mode}:${ip}`,
    userRateLimit: (mode, id) => `rl:user:${mode}:${id}`,
    endPointRateLimit: (name,key) => `rl:endpoint:${name}:${key}`,
    queueKey: (name)=>`queue:${name}`,
    memberKey: (name,id)=>`queue:${name}:member:${id}`,
    queueToken: (name,userId)=> `queue:${name}:token:${userId}`,
    queueAlive: (name,userId)=> `queue:${name}:alive:${userId}`,
    queueLock: (name)=> `queue:${name}:admission:lock`,
    queueUsedToken: (jti)=> `queue:token:used:${jti}`,
    queueBookingUserId: (userId)=>`queue:booking:token:${userId}`,
    queueBooking: ()=> `queue:booking`
}