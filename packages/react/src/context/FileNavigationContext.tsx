import React, { createContext, useContext, useMemo } from 'react';

export interface FileNavigationContextValue {
  onNavigateFile?: (path: string, line?: number | null) => void;
  cwd?: string | null;
}

const FileNavigationContext = createContext<FileNavigationContextValue | null>(null);

export function FileNavigationProvider({
  onNavigateFile,
  cwd,
  children,
}: FileNavigationContextValue & { children: React.ReactNode }) {
  const value = useMemo(() => ({ onNavigateFile, cwd }), [onNavigateFile, cwd]);
  return (
    <FileNavigationContext.Provider value={value}>
      {children}
    </FileNavigationContext.Provider>
  );
}

export function useOptionalFileNavigation(): FileNavigationContextValue | null {
  return useContext(FileNavigationContext);
}
