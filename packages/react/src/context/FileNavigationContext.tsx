import React, { createContext, useContext } from 'react';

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
  return (
    <FileNavigationContext.Provider value={{ onNavigateFile, cwd }}>
      {children}
    </FileNavigationContext.Provider>
  );
}

export function useOptionalFileNavigation(): FileNavigationContextValue | null {
  return useContext(FileNavigationContext);
}
