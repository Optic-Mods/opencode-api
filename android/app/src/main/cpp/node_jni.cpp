// JNI bridge to the embedded Node runtime (nodejs-mobile, Node 18.20.4).
//
// Structure follows the official nodejs-mobile Android sample
// (android/native-gradle-node-folder/app/src/main/cpp/native-lib.cpp):
//   * stdout/stderr are piped into logcat so Node logs are visible via `adb logcat`,
//   * argv is packed into one contiguous buffer, which libuv requires,
//   * node::Start(argc, argv) runs the runtime and BLOCKS until Node exits.
//
// Because node::Start() does not return until shutdown, Kotlin must call nativeStart()
// on a background thread (NodeRuntime does this on a dedicated thread).

#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>

#include <cstdio>
#include <cstring>

#include "node.h"

namespace {

constexpr const char *kTag = "opapi-node";

int g_stdout_pipe[2];
int g_stderr_pipe[2];
pthread_t g_stdout_thread;
pthread_t g_stderr_thread;

void *pump_stdout(void *) {
  char buffer[2048];
  ssize_t count;
  while ((count = read(g_stdout_pipe[0], buffer, sizeof(buffer) - 1)) > 0) {
    if (buffer[count - 1] == '\n') --count;  // __android_log adds its own newline.
    buffer[count] = '\0';
    __android_log_write(ANDROID_LOG_INFO, kTag, buffer);
  }
  return nullptr;
}

void *pump_stderr(void *) {
  char buffer[2048];
  ssize_t count;
  while ((count = read(g_stderr_pipe[0], buffer, sizeof(buffer) - 1)) > 0) {
    if (buffer[count - 1] == '\n') --count;
    buffer[count] = '\0';
    __android_log_write(ANDROID_LOG_ERROR, kTag, buffer);
  }
  return nullptr;
}

/** Starts redirecting this process's stdout/stderr into logcat. Safe to call once. */
void startLogcatRedirect() {
  setvbuf(stdout, nullptr, _IONBF, 0);
  if (pipe(g_stdout_pipe) == 0) {
    dup2(g_stdout_pipe[1], STDOUT_FILENO);
    if (pthread_create(&g_stdout_thread, nullptr, pump_stdout, nullptr) == 0) {
      pthread_detach(g_stdout_thread);
    }
  }

  setvbuf(stderr, nullptr, _IONBF, 0);
  if (pipe(g_stderr_pipe) == 0) {
    dup2(g_stderr_pipe[1], STDERR_FILENO);
    if (pthread_create(&g_stderr_thread, nullptr, pump_stderr, nullptr) == 0) {
      pthread_detach(g_stderr_thread);
    }
  }
}

}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_dev_opapi_router_NodeRuntime_nativeStart(JNIEnv *env,
                                              jobject /* this */,
                                              jobjectArray arguments) {
  const jsize argc = env->GetArrayLength(arguments);

  // First pass: total bytes needed for every argument plus its NUL terminator.
  size_t arena_size = 0;
  for (jsize i = 0; i < argc; ++i) {
    auto *argument = reinterpret_cast<jstring>(env->GetObjectArrayElement(arguments, i));
    const char *utf = env->GetStringUTFChars(argument, nullptr);
    arena_size += strlen(utf) + 1;
    env->ReleaseStringUTFChars(argument, utf);
    env->DeleteLocalRef(argument);
  }

  // Deliberately never freed: node::Start keeps referencing argv for the whole lifetime
  // of the runtime. This is the same trade-off the official sample makes with calloc.
  char *arena = new char[arena_size];
  char **argv = new char *[argc];

  char *cursor = arena;
  for (jsize i = 0; i < argc; ++i) {
    auto *argument = reinterpret_cast<jstring>(env->GetObjectArrayElement(arguments, i));
    const char *utf = env->GetStringUTFChars(argument, nullptr);
    strcpy(cursor, utf);
    argv[i] = cursor;
    cursor += strlen(utf) + 1;
    env->ReleaseStringUTFChars(argument, utf);
    env->DeleteLocalRef(argument);
  }

  startLogcatRedirect();

  __android_log_print(ANDROID_LOG_INFO, kTag, "starting node runtime (%d args)", static_cast<int>(argc));
  const int exit_code = node::Start(argc, argv);
  __android_log_print(ANDROID_LOG_INFO, kTag, "node runtime exited with code %d", exit_code);
  return static_cast<jint>(exit_code);
}
