// The knob's detents on iOS (src/haptics.ts), as android/.../Haptics.kt: a selection tick per notch, a firmer
// impact at its ends; the generators prepared when a turn starts, so the first notch is not late.

#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>

@interface AGHaptics : NSObject <RCTBridgeModule>
@end

@implementation AGHaptics {
    UISelectionFeedbackGenerator *_selection;
    UIImpactFeedbackGenerator *_impact;
}

RCT_EXPORT_MODULE(Haptics)

+ (BOOL)requiresMainQueueSetup
{
    return NO;
}

- (dispatch_queue_t)methodQueue
{
    return dispatch_get_main_queue();
}

- (void)generators
{
    if (!_selection) {
        _selection = [UISelectionFeedbackGenerator new];
        _impact = [[UIImpactFeedbackGenerator alloc] initWithStyle:UIImpactFeedbackStyleMedium];
    }
}

RCT_EXPORT_METHOD(prepare)
{
    [self generators];
    [_selection prepare];
    [_impact prepare];
}

RCT_EXPORT_METHOD(tick)
{
    [self generators];
    [_selection selectionChanged];
    [_selection prepare];
}

RCT_EXPORT_METHOD(stop)
{
    [self generators];
    [_impact impactOccurred];
    [_impact prepare];
}

@end
