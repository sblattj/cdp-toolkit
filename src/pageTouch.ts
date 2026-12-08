/**
 * Which tools may change a page, for the "untouched" mark on a tab's origin record.
 *
 * close_page {ifUntouched} closes a tab only if no tool that may change the page has run on it. The
 * browser can't answer that: page code run through evaluate_script can fill a field without user
 * activation, input events or a difference from the field's default.
 *
 * Every tool in the registry is in exactly one set (test/page-touch.test.ts). Only LEAVES_PAGE_ALONE
 * is consulted, so a tool in neither, or a library call with no tool name, counts as a change.
 *
 * This is not policy.ts's READ/MUTATING split. evaluate_script is READ there by decision and a change
 * here. Navigation is MUTATING there, but it replaces the document and leaves no input behind.
 * evaluate_script is never tried with throwOnSideEffect first: an async function that returns a
 * thenable passes that check and runs the page's `then` after it ended.
 */
export const LEAVES_PAGE_ALONE: ReadonlySet<string> = new Set([
  "list_pages", "new_page", "close_page", "select_page", "inspect_page_close_state",
  // A javascript: URL runs code, so navigatePage and newTrackedPage handle that themselves.
  "navigate_page",
  "wait_for", "take_snapshot", "take_screenshot", "list_contexts", "extract_page", "list_cookies",
  "list_console_messages", "get_console_message", "list_network_requests", "get_network_request",
  "performance_analyze_insight", "take_heapsnapshot", "list_mocks",
  "claim_page", "release_page", "list_leases",
  "list_tab_groups", "group_tabs", "ungroup_tabs",
]);

export const MAY_CHANGE_PAGE: ReadonlySet<string> = new Set([
  "evaluate_script",
  "click", "hover", "drag", "scroll", "dispatch_mouse", "click_focus_gated", "focus_emulation",
  "fill", "fill_form", "type_text", "press_key", "upload_file", "handle_dialog",
  "set_cookie", "delete_cookies", "grant_permissions", "wait_for_download",
  "emulate", "resize_page", "mock_request", "clear_mocks",
  "performance_start_trace", "performance_stop_trace", "performance_trace", "lighthouse_audit",
  "start_screen_recording", "stop_screen_recording",
]);

export function mayChangePage(tool: string | undefined): boolean {
  return tool === undefined || !LEAVES_PAGE_ALONE.has(tool);
}

/** The URL parser drops the whitespace and control characters a browser ignores in a scheme. */
export function runsCode(url: string | undefined): boolean {
  if (url === undefined) return false;
  try {
    return new URL(url).protocol === "javascript:";
  } catch {
    return false;
  }
}
