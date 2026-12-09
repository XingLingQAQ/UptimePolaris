import type { MonitorFilterStatus } from '../../types/monitor';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';

interface MonitorFilterContextValue {
  inputValue: string;
  searchTerm: string;
  setInputValue: (term: string) => void;
  clearSearch: () => void;
  isFiltering: boolean;
  searchTime: number;
  filterStatus: MonitorFilterStatus;
  setFilterStatus: (status: MonitorFilterStatus) => void;
  searchInGroup: boolean;
  setSearchInGroup: (value: boolean) => void;
}

const SEARCH_PARAM = 'search';
const STATUS_PARAM = 'status';
const SEARCH_GROUP_PARAM = 'group';
const FIXED_SEARCH_TIME = 0.1;
const DEBOUNCE_DELAY = 500;

const MonitorFilterContext = createContext<MonitorFilterContextValue | undefined>(undefined);

export function MonitorFilterProvider({ children }: { children: React.ReactNode }) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [searchParams] = useSearchParams();

  const [inputValue, setInputValueState] = useState(() => searchParams.get(SEARCH_PARAM) || '');
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get(SEARCH_PARAM) || '');
  const [filterStatus, setFilterStatusLocal] = useState<MonitorFilterStatus>(
    () => (searchParams.get(STATUS_PARAM) as MonitorFilterStatus) || 'all'
  );
  const [searchInGroup, setSearchInGroupLocal] = useState(
    () => searchParams.get(SEARCH_GROUP_PARAM) === 'true'
  );

  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isInitialRef = useRef(true);
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const searchParamsRef = useRef(searchParams);
  searchParamsRef.current = searchParams;

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const isFiltering = useMemo(() => {
    return Boolean(searchTerm.trim()) || filterStatus !== 'all' || searchInGroup;
  }, [searchTerm, filterStatus, searchInGroup]);

  const updateUrl = useCallback(
    (params: { search?: string; status?: MonitorFilterStatus; group?: boolean }) => {
      const urlParams = new URLSearchParams(searchParamsRef.current.toString());

      if (params.search !== undefined) {
        if (params.search) {
          urlParams.set(SEARCH_PARAM, params.search);
        } else {
          urlParams.delete(SEARCH_PARAM);
        }
      }

      if (params.status !== undefined) {
        if (params.status !== 'all') {
          urlParams.set(STATUS_PARAM, params.status);
        } else {
          urlParams.delete(STATUS_PARAM);
        }
      }

      if (params.group !== undefined) {
        if (params.group) {
          urlParams.set(SEARCH_GROUP_PARAM, 'true');
        } else {
          urlParams.delete(SEARCH_GROUP_PARAM);
        }
      }

      const queryString = urlParams.toString();
      const currentPath = pathnameRef.current;
      const newUrl = queryString ? `${currentPath}?${queryString}` : currentPath;
      void navigate(newUrl, { replace: true });
    },
    [navigate]
  );

  const setInputValue = useCallback(
    (value: string) => {
      setInputValueState(value);
      cancelDebounce();

      const scheduledPathname = pathnameRef.current;
      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        if (pathnameRef.current !== scheduledPathname) return;
        setSearchTerm(value);
        if (!isInitialRef.current) {
          updateUrl({ search: value });
        }
      }, DEBOUNCE_DELAY);
    },
    [cancelDebounce, updateUrl]
  );

  useEffect(() => {
    isInitialRef.current = false;
  }, []);

  useEffect(() => {
    cancelDebounce();
  }, [pathname, cancelDebounce]);

  const setFilterStatus = useCallback(
    (status: MonitorFilterStatus) => {
      setFilterStatusLocal(status);
      updateUrl({ status });
    },
    [updateUrl]
  );

  const setSearchInGroup = useCallback(
    (value: boolean) => {
      setSearchInGroupLocal(value);
      updateUrl({ group: value });
    },
    [updateUrl]
  );

  const clearSearch = useCallback(() => {
    setInputValueState('');
    setSearchTerm('');
    setFilterStatusLocal('all');
    setSearchInGroupLocal(false);

    cancelDebounce();

    updateUrl({ search: '', status: 'all', group: false });
  }, [cancelDebounce, updateUrl]);

  useEffect(() => {
    const urlSearchTerm = searchParams.get(SEARCH_PARAM) || '';
    const urlFilterStatus = (searchParams.get(STATUS_PARAM) as MonitorFilterStatus) || 'all';
    const urlSearchInGroup = searchParams.get(SEARCH_GROUP_PARAM) === 'true';

    if (urlSearchTerm !== searchTerm && urlSearchTerm !== inputValue) {
      setInputValueState(urlSearchTerm);
      setSearchTerm(urlSearchTerm);
    }

    if (urlFilterStatus !== filterStatus) {
      setFilterStatusLocal(urlFilterStatus);
    }

    if (urlSearchInGroup !== searchInGroup) {
      setSearchInGroupLocal(urlSearchInGroup);
    }
  }, [searchParams, searchTerm, inputValue, filterStatus, searchInGroup]);

  useEffect(() => cancelDebounce, [cancelDebounce]);

  return (
    <MonitorFilterContext.Provider
      value={{
        inputValue,
        searchTerm,
        setInputValue,
        clearSearch,
        isFiltering,
        searchTime: FIXED_SEARCH_TIME,
        filterStatus,
        setFilterStatus,
        searchInGroup,
        setSearchInGroup,
      }}
    >
      {children}
    </MonitorFilterContext.Provider>
  );
}

export function useMonitorFilters() {
  const context = useContext(MonitorFilterContext);

  if (context === undefined) {
    throw new Error('useMonitorFilters must be used within a MonitorFilterProvider');
  }

  return context;
}
