#ifdef _WIN32
#include <windows.h>
#include <delayimp.h>
#include <cstring>

static FARPROC WINAPI resolve_runtime(unsigned notification, PDelayLoadInfo info) {
  if (notification == dliNotePreLoadLibrary && _stricmp(info->szDll, "node.exe") == 0) {
    // Node-API exports belong to the hosting Bun executable, not a Node installation.
    return reinterpret_cast<FARPROC>(GetModuleHandleW(nullptr));
  }
  return nullptr;
}

// Match delayimp.h, which declares the hook const in current Windows SDKs.
decltype(__pfnDliNotifyHook2) __pfnDliNotifyHook2 = resolve_runtime;
#endif
