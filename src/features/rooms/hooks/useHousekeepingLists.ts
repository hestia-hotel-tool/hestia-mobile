import { useEffect, useState } from 'react';

import { DEFAULT_HOUSEKEEPING_LISTS, loadHousekeepingLists, type HousekeepingLists } from '../services/housekeepingLists';

/**
 * The hotel's checklists and reasons (Settings in the back office), shared
 * for the session. The built-in copy covers the first frame, so a checklist or
 * reason picker is never empty while the tables load.
 */
export function useHousekeepingLists(): HousekeepingLists {
  const [lists, setLists] = useState<HousekeepingLists>(DEFAULT_HOUSEKEEPING_LISTS);
  useEffect(() => {
    let cancelled = false;
    loadHousekeepingLists().then((next) => {
      if (!cancelled) setLists(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return lists;
}

export default useHousekeepingLists;
