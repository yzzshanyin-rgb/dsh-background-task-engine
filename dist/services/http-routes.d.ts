/**
 * Read/write API for the in-app task board (1.2.0 §6).
 *
 * The board lives in the DSH Web/Desktop page, so it talks to the plugin over
 * the host's own `webServer` — the same channel dshmarket and dsh-context use.
 *
 * Three rules shape this file:
 *   - every request passes a same-origin fence before any work happens. The host
 *     does not gate plugin routes with its RPC admission layer, so a route that
 *     skipped this would be callable by any web page the user has open.
 *   - the session is the *only* authority: every query is filtered by the
 *     `session` the page supplies, and no endpoint lists sessions. A caller
 *     cannot reach another session's tasks by guessing a task id, because the
 *     repository's ownership check answers "not found" identically.
 *   - the board never computes state. Progress, health and "can resume" are
 *     produced by the services; the client only formats them.
 */
import type { HostContextLike } from '../host.js';
import type { TaskEngine } from './engine.js';
export declare const ROUTE_PREFIX = "/dsh-background-task/api";
/**
 * Decide whether a request may touch plugin data.
 *
 * The host applies its Host/Origin fence to the RPC gateway, not to routes a
 * plugin registers, so this repeats the parts that matter for a local board:
 *
 *  - `Sec-Fetch-Site: cross-site` is refused outright: that header is set by the
 *    browser and cannot be forged by the page that triggers the request.
 *  - a present `Origin` must be this listener's own authority. That is what stops
 *    a page on another site from POSTing to `/action` with the user's cookies.
 *  - `Host` must be a loopback address, so a DNS
 *    rebinding attack cannot make the board answer for an attacker-controlled name.
 *
 * A request without `Origin` (curl, a native client, a same-origin navigation) is
 * allowed when its Host passes, matching how the host treats its own routes.
 */
export interface AdmissionInput {
    headers: Record<string, string | string[] | undefined>;
    bindHost?: string;
    remoteAddress?: string;
    protocol?: 'http:' | 'https:';
}
export type AdmissionVerdict = {
    ok: true;
} | {
    ok: false;
    status: number;
    reason: string;
};
export declare function admissionVerdict(request: AdmissionInput): AdmissionVerdict;
export declare function registerUiRoutes(ctx: HostContextLike, engine: () => TaskEngine, onRegistered?: (active: boolean) => void): void;
