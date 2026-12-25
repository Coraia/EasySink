#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface EasySinkPythonBridge : NSObject

/// Initializes embedded CPython 3.13 once and starts the local FastAPI/uvicorn backend.
/// Returns the JSON boot payload (`{"url","port","cookie_name","python"}`) on success.
+ (nullable NSString *)startBackendWithAppRoot:(NSString *)appRoot
                                  userDataDir:(NSString *)userDataDir
                                      dictDir:(NSString *)dictDir
                                        token:(NSString *)token
                                        error:(NSError * _Nullable * _Nullable)error;

@end

NS_ASSUME_NONNULL_END
