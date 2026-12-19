package com.agprojects.cutemusic;

// Where the leader of those playing together is (cutemusic/together.py _Where, the same here): its position =
// this device's monotonic time + offset. Two parts: the two devices' clocks (the looks with the shortest round trips
// of the last minute: a busy network does not move it), and the leader's position on its own clock. Times in seconds.

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;

final class LeaderClock {

    static final double APART = 0.1;        // more than this off: a jump (a seek)
    static final int BURST = 8;
    private static final double WINDOW = 60, DRIFT = 0.0002;

    private final ArrayDeque<double[]> looks = new ArrayDeque<>();      // when here, its clock - ours, round trip
    private final ArrayDeque<Double> places = new ArrayDeque<>();       // its position - its clock
    private int odd, strange;

    /** Another song, a pause: its position anew (the clocks stay) */
    void clear() {
        places.clear();
        odd = 0;
    }

    /** A look: asked at sent, answered at back, the position at its time mono; false: not believed yet */
    boolean add(double sent, double back, double position, double mono) {
        double here = (sent + back) / 2, trip = back - sent;
        double[] known = clocks();
        if (known != null && Math.abs(mono - here - known[0]) > (trip + known[1]) / 2 + 0.02) {
            if (++strange < 3) return false;        // not possible: a clock jumped (a device slept)
            looks.clear();
        }
        strange = 0;
        looks.addLast(new double[] {here, mono - here, trip});
        while (here - looks.peekFirst()[0] > WINDOW) looks.removeFirst();
        double place = position - mono;
        if (!places.isEmpty() && Math.abs(place - median(places)) > APART) {
            if (++odd < 2) return false;            // a seek: when the next look tells the same
            places.clear();
        }
        odd = 0;
        places.addLast(place);
        if (places.size() > 5) places.removeFirst();
        return true;
    }

    boolean sure() {
        return looks.size() >= BURST;
    }

    /** {its clock - ours, the shortest round trip}, null before any look */
    double[] clocks() {
        if (looks.isEmpty()) return null;
        double now = looks.peekLast()[0], best = Double.MAX_VALUE, trip = Double.MAX_VALUE;
        for (double[] look : looks) {
            best = Math.min(best, look[2] + (now - look[0]) * DRIFT);
            trip = Math.min(trip, look[2]);
        }
        ArrayList<Double> good = new ArrayList<>();
        for (double[] look : looks) {
            if (look[2] + (now - look[0]) * DRIFT <= best * 1.2 + 0.0005) good.add(look[1]);
        }
        return new double[] {median(good), trip};
    }

    boolean known() {
        return !looks.isEmpty() && !places.isEmpty();
    }

    double offset() {
        return clocks()[0] + median(places);
    }

    static double median(java.util.Collection<Double> values) {
        double[] sorted = new double[values.size()];
        int i = 0;
        for (double value : values) sorted[i++] = value;
        Arrays.sort(sorted);
        int n = sorted.length;
        return n % 2 == 1 ? sorted[n / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
    }
}
