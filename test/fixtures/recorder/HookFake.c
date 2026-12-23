// Windows の user32・kernel32 の代わり（Linux の開発機での試験用）。本物の監視はせず、付け外しの順番だけを出力する。
// press(vk) は、付いているキーの監視に、そのキーを渡して返事を受け取る（監視がない時は -1。77 は「次のアプリへ渡した」）
#include <pthread.h>
#include <stdio.h>
#include <string.h>
#include <stdint.h>
typedef struct { void* hwnd; uint32_t message; void* w; void* l; uint32_t time; int x, y; } MSG;
static pthread_mutex_t m = PTHREAD_MUTEX_INITIALIZER; static pthread_cond_t c = PTHREAD_COND_INITIALIZER;
static int q[64], n = 0; typedef void* (*Proc)(int, void*, void*); static Proc keyp = 0;
#define LOG(...) do { printf(__VA_ARGS__); fflush(stdout); } while (0)
void* SetWindowsHookEx(int id, Proc p, void* mod, uint32_t t) { LOG("HOOK+ %s\n", id == 13 ? "key" : "mouse"); if (id == 13) keyp = p; return (void*)(intptr_t)(id); }
int UnhookWindowsHookEx(void* h) { LOG("HOOK- %s\n", (intptr_t)h == 13 ? "key" : "mouse"); if ((intptr_t)h == 13) keyp = 0; return 1; }
int RegisterHotKey(void* h, int id, uint32_t mod, uint32_t vk) { LOG("HOTKEY+ %x %x\n", mod, vk); return 1; }
int UnregisterHotKey(void* h, int id) { LOG("HOTKEY-\n"); return 1; }
int PostThreadMessage(uint32_t t, int msg, void* w, void* l) { pthread_mutex_lock(&m); q[n++] = msg; pthread_cond_signal(&c); pthread_mutex_unlock(&m); return 1; }
int GetMessage(MSG* out, void* h, uint32_t a, uint32_t b) { pthread_mutex_lock(&m); while (!n) pthread_cond_wait(&c, &m); int x = q[0]; memmove(q, q + 1, --n * sizeof(int)); pthread_mutex_unlock(&m); memset(out, 0, sizeof *out); out->message = x; return x != 0x12; }
void* DispatchMessage(void* p) { return 0; } int TranslateMessage(void* p) { return 0; }
uint32_t GetCurrentThreadId() { return 7; } void* GetModuleHandle(void* s) { return (void*)1; }
void* CallNextHookEx(void* a, int b, void* w, void* l) { return (void*)77; }
short GetAsyncKeyState(int vk) { return 0; } void* GetForegroundWindow() { return 0; } int GetCursorPos(int* p) { p[0] = p[1] = 5; return 1; }
void* GetAncestor(void* h, uint32_t f) { return h; } uint32_t GetWindowThreadProcessId(void* h, uint32_t* p) { *p = 0; return 0; }
long press(int vk) { uint32_t k[8] = { vk, 0x43 }; return keyp ? (long)keyp(0, (void*)0x100, k) : -1; }
