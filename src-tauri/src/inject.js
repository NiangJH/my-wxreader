/*
 * The page adapter is split by responsibility:
 *   inject_core.js   — constants, settings application, reader-root gate
 *   inject_canvas.js — Canvas text/background hooks and layout guards
 *   inject_tail.js   — mode detection, metrics, network/error UI, DOM bootstrap
 *
 * lib.rs concatenates the three files at build time in that order.  Keeping
 * them separate prevents the Canvas paint rules from being tangled with
 * window/reader lifecycle code.
 */
