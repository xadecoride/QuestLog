package app.questlog.client

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/**
 * Home-screen "Today" widget scaffold (ADR-036).
 * Opens the app and passes the "questlog_widget=today" extra; wiring this extra
 * into the Tauri WebView URL (?widget=today) and native rendering are pending
 * verification on Android SDK/emulator (unavailable in this environment).
 */
class TodayWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        for (id in appWidgetIds) {
            val intent = Intent(Intent.ACTION_MAIN).apply {
                component = ComponentName(context, MainActivity::class.java)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                putExtra("questlog_widget", "today")
            }
            val pending = PendingIntent.getActivity(
                context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val views = RemoteViews(context.packageName, R.layout.widget_today_layout)
            views.setOnClickPendingIntent(R.id.open_today, pending)
            appWidgetManager.updateAppWidget(id, views)
        }
    }
}
