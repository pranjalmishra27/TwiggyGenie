import { EventEmitter } from "node:events";

/**
 * In-process event bus.
 *  "order" -> { userId, order }   order created or status changed
 *  "cart"  -> { userId }          cart mutated (by Genie, REST or any external MCP client)
 */
export const bus = new EventEmitter();
bus.setMaxListeners(1000);
