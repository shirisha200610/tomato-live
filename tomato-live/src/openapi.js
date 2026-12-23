const sec = [{ bearerAuth: [] }];
const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const json = (schema) => ({ content: { 'application/json': { schema } } });
const R = (d, s) => ({ description: d, ...(s ? json(s) : {}) });

module.exports = {
  openapi: '3.0.3',
  info: { title: 'Tomato Live API', version: '1.0.0', description: 'Order dispatch and live tracking backend. Error format: {"error":{"code","message","details?"}}.' },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: {
      Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' }, details: {} } } } },
      Order: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string', enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'] }, total: { type: 'number' }, payment_status: { type: 'string' }, rider_id: { type: 'string', nullable: true }, eta: { type: 'object' } } },
      Loc: { type: 'object', required: ['lat', 'lng'], properties: { lat: { type: 'number' }, lng: { type: 'number' } } },
    },
  },
  paths: {
    '/api/auth/register': { post: { tags: ['auth'], summary: 'Register customer/restaurant/rider', requestBody: json({ type: 'object', required: ['name', 'email', 'password', 'role'], properties: { name: { type: 'string' }, email: { type: 'string' }, password: { type: 'string', minLength: 8 }, role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, lat: { type: 'number' }, lng: { type: 'number' }, capacity: { type: 'integer' } } }), responses: { 201: R('Created + JWT'), 400: R('Validation error', ref('Error')), 409: R('Email taken', ref('Error')) } } },
    '/api/auth/login': { post: { tags: ['auth'], summary: 'Login, returns JWT', requestBody: json({ type: 'object', required: ['email', 'password'], properties: { email: { type: 'string' }, password: { type: 'string' } } }), responses: { 200: R('JWT'), 401: R('Bad credentials', ref('Error')) } } },
    '/api/orders': {
      post: { tags: ['orders'], summary: 'Create order (customer). Idempotent via Idempotency-Key.', security: sec, parameters: [{ name: 'Idempotency-Key', in: 'header', schema: { type: 'string' } }],
        requestBody: json({ type: 'object', required: ['restaurant_id', 'items'], properties: { restaurant_id: { type: 'string' }, items: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, qty: { type: 'integer' }, price: { type: 'number' } } } }, delivery: ref('Loc') } }),
        responses: { 201: R('Created', ref('Order')), 200: R('Idempotent replay of an earlier request', ref('Order')), 422: R('Idempotency-Key reused with different payload', ref('Error')) } },
      get: { tags: ['orders'], summary: "List the customer's orders", security: sec, responses: { 200: R('OK') } },
    },
    '/api/orders/{id}': { get: { tags: ['orders'], summary: 'Get order', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: R('OK', ref('Order')), 403: R('Not your order', ref('Error')), 404: R('Not found', ref('Error')) } } },
    '/api/orders/{id}/status': { post: { tags: ['orders'], summary: 'Transition order state', description: 'PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED; CANCELLED from PLACED/ACCEPTED/READY. ACCEPTED requires payment (402). Illegal transitions: 409 ILLEGAL_TRANSITION.', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json({ type: 'object', required: ['status'], properties: { status: { type: 'string' } } }), responses: { 200: R('OK', ref('Order')), 402: R('Payment required', ref('Error')), 403: R('Role not allowed', ref('Error')), 409: R('Illegal transition', ref('Error')) } } },
    '/api/orders/{id}/track': { get: { tags: ['tracking'], summary: 'Server-Sent Events stream', description: 'Auth via Authorization header or ?token=. Events: snapshot, status, rider_assigned, location, payment, eta. Each data payload: {order_id,status,rider_id,rider_location,eta:{eta_seconds,eta_at,basis}}.', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'token', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'text/event-stream' } } } },
    '/api/riders/{id}/location': { post: { tags: ['riders'], summary: 'Location ping (every ~5s)', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], requestBody: json(ref('Loc')), responses: { 202: R('Accepted') } } },
    '/api/riders/{id}/offers': { get: { tags: ['riders'], summary: 'Live offers for this rider', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: R('{offers:[{offer_id,order_id,...}]}') } } },
    '/api/riders/{id}/offers/{offerId}/accept': { post: { tags: ['riders'], summary: 'Accept an offer (30s window)', security: sec, parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }, { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: R('Accepted'), 409: R('OFFER_EXPIRED / ORDER_UNAVAILABLE / CAPACITY_EXCEEDED', ref('Error')) } } },
    '/api/payments/webhook': { post: { tags: ['payments'], summary: 'Signed payment webhook', description: 'Header X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>. Forged or stale (>300s) signatures: 400. Duplicate event id: 200 {duplicate:true}.', parameters: [{ name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' } }], requestBody: json({ type: 'object', properties: { id: { type: 'string' }, type: { type: 'string', example: 'payment.succeeded' }, data: { type: 'object', properties: { order_id: { type: 'string' }, amount: { type: 'number' } } } } }), responses: { 200: R('Processed or duplicate'), 400: R('Invalid signature', ref('Error')), 422: R('Amount mismatch', ref('Error')) } } },
    '/api/payments/mock/charge': { post: { tags: ['payments'], summary: 'Mock provider: pay an order (sends itself a signed webhook)', security: sec, requestBody: json({ type: 'object', required: ['order_id'], properties: { order_id: { type: 'string' } } }), responses: { 200: R('OK') } } },
    '/api/support/ask': { post: { tags: ['support'], summary: 'AI support (tool-grounded)', security: sec, requestBody: json({ type: 'object', required: ['question'], properties: { question: { type: 'string' }, order_id: { type: 'string' } } }), responses: { 200: R('{answer, order_id, status, delay_reason, tool_calls}') } } },
    '/api/admin/delay-report': { get: { tags: ['admin'], summary: 'Ops: late orders classified by reason', security: sec, responses: { 200: R('OK') } } },
    '/api/eval/actors': { post: { tags: ['eval'], summary: 'Test hook (EVAL_ENABLED=true): create riders/restaurants/customers with tokens', requestBody: json({ type: 'object', properties: { riders: { type: 'integer' }, restaurants: { type: 'integer' }, customers: { type: 'integer' }, near: ref('Loc'), rider_capacity: { type: 'integer' } } }), responses: { 200: R('actors + tokens') } } },
  },
};
