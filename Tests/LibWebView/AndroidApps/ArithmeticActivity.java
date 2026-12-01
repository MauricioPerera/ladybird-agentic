package work.automators.apkcounter;

import android.app.Activity;
import android.app.Application;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager.NameNotFoundException;
import android.content.res.Configuration;
import android.content.res.TypedArray;
import android.graphics.Matrix;
import android.util.AttributeSet;
import android.util.TypedValue;
import android.os.Bundle;
import android.view.LayoutInflater;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;
import java.util.concurrent.atomic.AtomicReference;

public final class ArithmeticActivity extends BaseArithmeticActivity implements LayoutInflater.Factory2 {
    private int taps;
    private Button loop;
    private Button recursion;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        LayoutInflater inflater = getLayoutInflater();
        inflater.setFactory2(this);
        View layout = inflater.inflate(R.layout.arithmetic, null, false);
        setContentView(layout);
        result = findViewById(R.id.result);
        Button calculate = findViewById(R.id.calculate);

        Configuration configuration = getResources().getConfiguration();
        if ((configuration.uiMode & Configuration.UI_MODE_NIGHT_MASK) == 0 || getWindow().getCallback() != this) {
            result.setText("Missing Activity configuration");
        } else if (!(calculate instanceof FixtureButton) || !resourcesAreAvailable() || !matrixIsAvailable()) {
            result.setText("Missing compiled resources");
        } else {
            try {
                int flags = getPackageManager().getActivityInfo(new ComponentName(this, getClass()), 0).configChanges;
                if (flags != (android.content.pm.ActivityInfo.CONFIG_ORIENTATION | android.content.pm.ActivityInfo.CONFIG_SCREEN_SIZE)) {
                    result.setText("Wrong manifest configuration");
                } else {
                    result.setText(getApplication().getSharedPreferences("test", MODE_PRIVATE)
                        .getString("initial-label", "Missing application callback"));
                }
            } catch (NameNotFoundException exception) {
                result.setText("Launcher metadata unavailable");
            }
        }
        calculate.setOnClickListener(this);
        loop = findViewById(R.id.loop);
        loop.setOnClickListener(this);
        recursion = findViewById(R.id.recursion);
        recursion.setOnClickListener(this);
    }

    @Override
    public View onCreateView(View parent, String name, Context context, AttributeSet attrs) {
        return onCreateView(name, context, attrs);
    }

    @Override
    public View onCreateView(String name, Context context, AttributeSet attrs) {
        return name.equals("Button") ? new FixtureButton(context, attrs) : null;
    }

    public static final class FixtureButton extends Button {
        FixtureButton(Context context, AttributeSet attrs) {
            super(context, attrs);
        }
    }

    private boolean matrixIsAvailable() {
        Matrix matrix = new Matrix();
        matrix.setTranslate(2f, 3f);
        matrix.postScale(2f, 2f);
        float[] point = {1f, 2f};
        matrix.mapPoints(point);
        return point[0] == 6f && point[1] == 10f;
    }

    private boolean resourcesAreAvailable() {
        TypedArray style = obtainStyledAttributes(new int[] { android.R.attr.windowBackground, R.attr.unsetValue });
        TypedValue color = new TypedValue();
        getResources().getValue(R.color.fixture_background, color, true);
        boolean matches = style.hasValue(0)
            && style.getResourceId(0, 0) == R.color.fixture_background
            && style.getColor(0, 0) == color.data
            && color.data == 0xff102030
            && !style.hasValue(1)
            && style.getResourceId(1, -1) == -1;
        style.recycle();
        return matches;
    }

    public static final class Startup extends Application {
        @Override
        public void onCreate() {
            super.onCreate();
            getSharedPreferences("test", MODE_PRIVATE).edit().putString("initial-label", "Ready").apply();
        }
    }

    private void recurse() {
        recurse();
    }

    @Override
    public void onClick(View view) {
        if (view == loop) {
            while (true)
                ++taps;
        }
        if (view == recursion) {
            recurse();
            return;
        }
        ++taps;
        result.setText(Integer.toString(sum(taps * 3)));
    }
}

abstract class BaseArithmeticActivity extends Activity implements View.OnClickListener {
    private static long step = initialStep();
    protected TextView result;

    private static long initialStep() {
        return 7L;
    }

    protected final synchronized int sum(int count) {
        Step[] steps = new Step[1];
        steps[0] = new AtomicReference<Step>(new FixedStep(step)).get();
        long total = 0L;
        synchronized (steps) {
            for (int i = 0; i < count; i++)
                total = steps[0].addTo(total);
        }
        try {
            throw new IllegalStateException("test dispatch");
        } catch (IllegalStateException expected) {
            return (int) total;
        }
    }
}

interface Step {
    long addTo(long value);
}

final class FixedStep implements Step {
    private final long amount;

    FixedStep(long amount) {
        this.amount = amount;
    }

    @Override
    public long addTo(long value) {
        return amount + value;
    }
}
