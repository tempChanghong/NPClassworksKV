export const NOTICE_TITLE_LIMIT = 160;
export const NOTICE_CONTENT_LIMIT = 8000;

// JavaScript and .NET String.Length both count UTF-16 code units.
export function nativeNoticeLimitViolations(title, content) {
    return {
        title: typeof title === "string" && title.length > NOTICE_TITLE_LIMIT,
        content: typeof content === "string" && content.length > NOTICE_CONTENT_LIMIT,
    };
}
