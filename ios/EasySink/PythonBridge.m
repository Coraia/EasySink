#import "PythonBridge.h"
#import <Python/Python.h>

static BOOL gPythonInitialized = NO;
static PyThreadState *gMainThreadState = NULL;

static NSError *EasySinkPythonError(NSString *message) {
    return [NSError errorWithDomain:@"com.coraia.easysink.python"
                               code:1
                           userInfo:@{NSLocalizedDescriptionKey: message ?: @"Embedded Python error"}];
}

static NSString *FetchPythonExceptionString(void) {
    PyObject *exc = PyErr_GetRaisedException();
    if (!exc) {
        return @"Unknown Python exception";
    }
    NSString *result = nil;
    PyObject *tbMod = PyImport_ImportModule("traceback");
    if (tbMod) {
        PyObject *formatted = PyObject_CallMethod(tbMod, "format_exception", "O", exc);
        if (formatted && PyList_Check(formatted)) {
            PyObject *sep = PyUnicode_FromString("");
            PyObject *joined = sep ? PyUnicode_Join(sep, formatted) : NULL;
            if (joined) {
                const char *utf8 = PyUnicode_AsUTF8(joined);
                if (utf8) {
                    result = [NSString stringWithUTF8String:utf8];
                }
                Py_DECREF(joined);
            }
            Py_XDECREF(sep);
        }
        Py_XDECREF(formatted);
        Py_DECREF(tbMod);
    }
    if (!result) {
        PyObject *strObj = PyObject_Str(exc);
        if (strObj) {
            const char *utf8 = PyUnicode_AsUTF8(strObj);
            if (utf8) {
                result = [NSString stringWithUTF8String:utf8];
            }
            Py_DECREF(strObj);
        }
    }
    Py_DECREF(exc);
    PyErr_Clear();
    return result ?: @"Python exception";
}

@implementation EasySinkPythonBridge

+ (BOOL)ensureInitializedWithBundlePath:(NSString *)bundlePath
                                  error:(NSError * _Nullable * _Nullable)error {
    if (gPythonInitialized) {
        return YES;
    }

    PyPreConfig preconfig;
    PyPreConfig_InitIsolatedConfig(&preconfig);
    preconfig.utf8_mode = 1;
    PyStatus status = Py_PreInitialize(&preconfig);
    if (PyStatus_Exception(status)) {
        if (error) {
            *error = EasySinkPythonError([NSString stringWithFormat:@"Py_PreInitialize failed: %s", status.err_msg ?: "unknown"]);
        }
        return NO;
    }

    PyConfig config;
    PyConfig_InitIsolatedConfig(&config);
    config.write_bytecode = 0;
    config.install_signal_handlers = 0;
    config.buffered_stdio = 0;
    config.parse_argv = 0;

    NSString *pythonHome = [bundlePath stringByAppendingPathComponent:@"python"];
    NSString *stdlibPath = [pythonHome stringByAppendingPathComponent:@"lib/python3.13"];
    NSString *dynloadPath = [stdlibPath stringByAppendingPathComponent:@"lib-dynload"];
    NSString *sitePackages = [stdlibPath stringByAppendingPathComponent:@"site-packages"];
    NSString *appSrc = [bundlePath stringByAppendingPathComponent:@"app/src"];
    NSString *appPython = [bundlePath stringByAppendingPathComponent:@"app/python"];

    status = PyConfig_SetBytesString(&config, &config.home, pythonHome.fileSystemRepresentation);
    if (PyStatus_Exception(status)) {
        PyConfig_Clear(&config);
        if (error) {
            *error = EasySinkPythonError([NSString stringWithFormat:@"PyConfig home failed: %s", status.err_msg ?: "unknown"]);
        }
        return NO;
    }

    config.module_search_paths_set = 1;
    NSArray<NSString *> *searchPaths = @[stdlibPath, dynloadPath, sitePackages, appSrc, appPython];
    for (NSString *path in searchPaths) {
        status = PyWideStringList_Append(&config.module_search_paths, Py_DecodeLocale(path.fileSystemRepresentation, NULL));
        if (PyStatus_Exception(status)) {
            PyConfig_Clear(&config);
            if (error) {
                *error = EasySinkPythonError([NSString stringWithFormat:@"PyConfig path failed: %s", status.err_msg ?: "unknown"]);
            }
            return NO;
        }
    }

    status = Py_InitializeFromConfig(&config);
    PyConfig_Clear(&config);
    if (PyStatus_Exception(status)) {
        if (error) {
            *error = EasySinkPythonError([NSString stringWithFormat:@"Py_InitializeFromConfig failed: %s", status.err_msg ?: "unknown"]);
        }
        return NO;
    }

    // Release the main thread's GIL so worker threads (including uvicorn) can run freely.
    gMainThreadState = PyEval_SaveThread();
    gPythonInitialized = YES;
    return YES;
}

+ (nullable NSString *)startBackendWithAppRoot:(NSString *)appRoot
                                  userDataDir:(NSString *)userDataDir
                                      dictDir:(NSString *)dictDir
                                        token:(NSString *)token
                                        error:(NSError * _Nullable * _Nullable)error {
    @synchronized(self) {
        NSString *bundlePath = [[NSBundle mainBundle] bundlePath];
        if (![self ensureInitializedWithBundlePath:bundlePath error:error]) {
            return nil;
        }

        PyGILState_STATE gil = PyGILState_Ensure();
        NSString *jsonResult = nil;
        NSError *callError = nil;

        PyObject *mod = PyImport_ImportModule("ios_backend");
        if (!mod) {
            callError = EasySinkPythonError(FetchPythonExceptionString());
        } else {
            PyObject *fn = PyObject_GetAttrString(mod, "start_backend");
            if (!fn || !PyCallable_Check(fn)) {
                callError = EasySinkPythonError(@"ios_backend.start_backend not callable");
            } else {
                PyObject *args = Py_BuildValue(
                    "(ssss)",
                    appRoot.UTF8String,
                    userDataDir.UTF8String,
                    dictDir.UTF8String,
                    token.UTF8String
                );
                PyObject *ret = args ? PyObject_CallObject(fn, args) : NULL;
                Py_XDECREF(args);
                if (!ret) {
                    callError = EasySinkPythonError(FetchPythonExceptionString());
                } else {
                    const char *utf8 = PyUnicode_AsUTF8(ret);
                    if (utf8) {
                        jsonResult = [NSString stringWithUTF8String:utf8];
                    } else {
                        callError = EasySinkPythonError(@"start_backend returned non-string");
                    }
                    Py_DECREF(ret);
                }
            }
            Py_XDECREF(fn);
            Py_DECREF(mod);
        }

        PyGILState_Release(gil);
        if (callError && error) {
            *error = callError;
        }
        return jsonResult;
    }
}

+ (nullable NSString *)ensureBackendAliveWithError:(NSError * _Nullable * _Nullable)error {
    @synchronized(self) {
        if (!gPythonInitialized) {
            if (error) {
                *error = EasySinkPythonError(@"Python runtime not initialized");
            }
            return nil;
        }

        PyGILState_STATE gil = PyGILState_Ensure();
        NSString *jsonResult = nil;
        NSError *callError = nil;

        PyObject *mod = PyImport_ImportModule("ios_backend");
        if (!mod) {
            callError = EasySinkPythonError(FetchPythonExceptionString());
        } else {
            PyObject *fn = PyObject_GetAttrString(mod, "ensure_backend_alive");
            if (!fn || !PyCallable_Check(fn)) {
                callError = EasySinkPythonError(@"ios_backend.ensure_backend_alive not callable");
            } else {
                PyObject *ret = PyObject_CallNoArgs(fn);
                if (!ret) {
                    callError = EasySinkPythonError(FetchPythonExceptionString());
                } else {
                    const char *utf8 = PyUnicode_AsUTF8(ret);
                    if (utf8) {
                        jsonResult = [NSString stringWithUTF8String:utf8];
                    } else {
                        callError = EasySinkPythonError(@"ensure_backend_alive returned non-string");
                    }
                    Py_DECREF(ret);
                }
            }
            Py_XDECREF(fn);
            Py_DECREF(mod);
        }

        PyGILState_Release(gil);
        if (callError && error) {
            *error = callError;
        }
        return jsonResult;
    }
}

@end
