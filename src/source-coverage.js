// Common host signals for the reply details and recurring task comparison.
// A 200 response can still be a partial page or require a fresh sign-in.
export function unavailableSource(result) {
  return Boolean(result && (result.error || result.ok === false || result.sign_in_required || result.sign_in_expired ||
    result.missing_permission || result.bodyUnavailable || result.http_status >= 400 ||
    (typeof result.status === "number" && (result.status < 200 || result.status >= 300))));
}

export function partialSource(result, followedPages = false) {
  return Boolean(result && (result.complete === false || result.partial || result.incomplete || result.result_omitted ||
    result.truncated || result.content_truncated || result.download_truncated || result.full_output_truncated ||
    result.page_truncated || result.more_fields || result.incompleteSearch || result.has_more || result.more ||
    result.next_start != null || result.next_offset != null || result.nextPageToken ||
    (!followedPages && (result.next_link || result["@odata.nextLink"])) ||
    result.errors?.length || result.warnings?.length || result.timed_out || result.cancelled ||
    (Array.isArray(result.items) && result.items.some(item => item?.truncated || item?.partial ||
      item?.bodyUnavailable || item?.outcome_unknown))));
}
