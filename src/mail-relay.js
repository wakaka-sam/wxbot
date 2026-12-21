import { createRequestRelay } from './request-relay.js';
export const createMailRelay=(home,onRequest,options)=>createRequestRelay(home,onRequest,options);
