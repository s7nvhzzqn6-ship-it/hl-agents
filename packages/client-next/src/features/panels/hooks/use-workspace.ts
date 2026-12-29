import { useCallback, useEffect, useRef, useState } from "react";
import type {
  WorkspaceGitStatusView,
  WorkspaceSearchEntryView,
  WorkspaceTreeView,
} from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../types.ts";

export interface WorkspaceTreeController {
  dirs: Record<string, WorkspaceTreeView | null>;
  expanded: ReadonlySet<string>;
  rootName: string;
  listError: string | null;
  git: WorkspaceGitStatusView | null;
  gitError: string | null;
  gitLoading: boolean;
  query: string;
  setQuery: (value: string) => void;
  searchResults: WorkspaceSearchEntryView[];
  searchTruncated: boolean;
  searching: boolean;
  searchError: string | null;
  toggleDir: (path: string) => void;
  loadDir: (path: string) => Promise<void>;
  refreshGit: () => void;
  refreshAll: () => void;
}

export function useWorkspaceTree(botId: string): WorkspaceTreeController {
  const [dirs, setDirs] = useState<Record<string, WorkspaceTreeView | null>>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [rootName, setRootName] = useState("");
  const [listError, setListError] = useState<string | null>(null);
  const [git, setGit] = useState<WorkspaceGitStatusView | null>(null);
  const [gitError, setGitError] = useState<string | null>(null);
  const [gitLoading, setGitLoading] = useState(false);
  const [gitSeq, setGitSeq] = useState(0);
  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<WorkspaceSearchEntryView[]>([]);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const seqRef = useRef(new Map<string, number>());
  const expandedRef = useRef<ReadonlySet<string>>(expanded);
  expandedRef.current = expanded;

  const loadDir = useCallback(
    async (dirPath: string): Promise<void> => {
      if (!botId) return;
      const seq = (seqRef.current.get(dirPath) ?? 0) + 1;
      seqRef.current.set(dirPath, seq);
      try {
        const view = await api.workspaceTree(botId, dirPath);
        if (seq !== seqRef.current.get(dirPath)) return;
        setRootName(view.root);
        setDirs((current) => ({ ...current, [dirPath]: view }));
        setListError(view.error ?? null);
      } catch (caught) {
        if (seq !== seqRef.current.get(dirPath)) return;
        setDirs((current) => ({ ...current, [dirPath]: null }));
        setListError(errorMessage(caught));
      }
    },
    [botId],
  );

  const toggleDir = useCallback(
    (path: string): void => {
      const wasExpanded = expandedRef.current.has(path);
      setExpanded((current) => {
        const next = new Set(current);
        if (next.has(path)) next.delete(path);
        else next.add(path);
        return next;
      });
      if (!wasExpanded) void loadDir(path);
    },
    [loadDir],
  );

  const refreshGit = useCallback((): void => setGitSeq((value) => value + 1), []);

  const refreshAll = useCallback((): void => {
    seqRef.current.clear();
    setListError(null);
    void loadDir("");
    setGitSeq((value) => value + 1);
  }, [loadDir]);

  useEffect(() => {
    seqRef.current.clear();
    setDirs({});
    setExpanded(new Set<string>());
    setRootName("");
    setListError(null);
    setGit(null);
    setGitError(null);
    setQuery("");
    setSearchResults([]);
    setSearchTruncated(false);
    setSearchError(null);
    if (botId) void loadDir("");
  }, [botId, loadDir]);

  useEffect(() => {
    if (!botId) return;
    let alive = true;
    setGitLoading(true);
    setGitError(null);
    void api
      .workspaceGitStatus(botId)
      .then((value) => {
        if (!alive) return;
        setGit(value);
        if (value.error) setGitError(value.error);
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setGit(null);
        setGitError(errorMessage(caught));
      })
      .finally(() => {
        if (alive) setGitLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [botId, gitSeq]);

  useEffect(() => {
    if (!botId) return;
    const needle = query.trim();
    if (!needle) {
      setSearchResults([]);
      setSearchTruncated(false);
      setSearching(false);
      setSearchError(null);
      return;
    }
    let alive = true;
    setSearching(true);
    setSearchError(null);
    const timer = window.setTimeout(() => {
      void api
        .workspaceSearch(botId, needle)
        .then((result) => {
          if (!alive) return;
          setSearchResults(result.results);
          setSearchTruncated(result.truncated);
          setSearching(false);
        })
        .catch((caught: unknown) => {
          if (!alive) return;
          setSearchResults([]);
          setSearchTruncated(false);
          setSearching(false);
          setSearchError(errorMessage(caught));
        });
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [botId, query]);

  return {
    dirs,
    expanded,
    rootName,
    listError,
    git,
    gitError,
    gitLoading,
    query,
    setQuery,
    searchResults,
    searchTruncated,
    searching,
    searchError,
    toggleDir,
    loadDir,
    refreshGit,
    refreshAll,
  };
}
