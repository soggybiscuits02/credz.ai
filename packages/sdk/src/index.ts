/**
 * @credz/sdk — buyer SDK for the credz.ai clearinghouse.
 *
 * - OpenAI-compatible client (`CredzClient`) with automatic EIP-712 voucher
 *   signing (`VoucherManager`)
 * - Streaming SSE parser (`parseSseChunks`)
 * - EIP-712 local signing helpers for the clearinghouse voucher & settlement
 * - Subpath-free re-exports of the shared types a buyer needs
 */
export * from './client.js';
export * from './settlement.js';
export * from './voucher-store.js';
export * from './confidential.js';
export * from './chain.js';
