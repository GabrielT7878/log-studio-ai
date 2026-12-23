// Diferenças de sistema visíveis na interface.

export const isWindows = /Windows/i.test(navigator.userAgent);

/** Programa de arquivos do sistema, para "Abrir no …" e "Mostrar no …". */
export const FILE_MANAGER = isWindows ? "Explorer" : "gerenciador de arquivos";
/** Completa "será movido para a …". */
export const TRASH = isWindows ? "Lixeira do Windows" : "Lixeira";
/** Nome do shell dos terminais e scripts. */
export const SHELL = isWindows ? "PowerShell" : "Shell";
/** Completa "comando do …". */
export const SHELL_COMMAND = isWindows ? "PowerShell" : "shell";
