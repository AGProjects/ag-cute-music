// The app's version on iOS (the About panel, src/AppMenu.tsx; Android's: Updater.kt info()): CFBundleShortVersionString
// (MARKETING_VERSION: AG CuteMusic's version, build_ios.sh) and CFBundleVersion (its build number).

#import <React/RCTBridgeModule.h>

@interface AGAppInfo : NSObject <RCTBridgeModule>
@end

@implementation AGAppInfo

RCT_EXPORT_MODULE(AppInfo)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (NSDictionary *)constantsToExport
{
    NSDictionary *info = NSBundle.mainBundle.infoDictionary;
    return @{@"version": info[@"CFBundleShortVersionString"] ?: @"", @"build": info[@"CFBundleVersion"] ?: @""};
}

@end
