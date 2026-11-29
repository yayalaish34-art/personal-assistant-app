// Which event, if any, the groceries of one request are for.
//
// "I'm hosting dinner on Friday" makes one event and a shopping list. When the
// event is cancelled later she should ask whether the groceries go too — which
// needs the items to remember which event they were bought for. The link is
// made when the request's changes are applied: if the batch creates exactly ONE
// ordinary event, every shopping item in the same batch is stamped with that
// event's id (`forEventId`). Anything ambiguous (two events, a series, a block
// of work time) links nothing, and the server falls back to matching words.
//
// Pure, no React Native imports: the backend's tests import this file.

export interface LinkableAction {
  tool: string;
  arguments?: Record<string, unknown>;
}

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** The one ordinary event this batch creates, or null when there is none or more than one. */
export function eventForGroceries<T extends LinkableAction>(actions: T[]): T | null {
  const made = actions.filter((a) => {
    if (a.tool !== 'create_event') return false;
    const args = a.arguments ?? {};
    if (text(args.seriesId) || text(args.workBlockId)) return false;
    const starts = text(args.startsAt);
    return Boolean(text(args.title) && starts && !Number.isNaN(new Date(starts).getTime()));
  });
  return made.length === 1 ? made[0]! : null;
}
