package work.automators.apkcounter;

import android.app.Activity;
import android.os.Bundle;
import android.view.View;
import android.widget.Button;

public final class CounterActivity extends Activity implements View.OnClickListener {
    private int count;

    public void onCreate(Bundle state) {
        super.onCreate(state);
        Button button = new Button(this);
        button.setText("Count taps");
        button.setOnClickListener(this);
        setContentView(button);
    }

    public void onClick(View view) {
        count++;
        ((Button) view).setText(Integer.toString(count));
    }
}
