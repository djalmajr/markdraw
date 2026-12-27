/* A GTK module (GTK_MODULES=<path>) for the test app: its windows act as the active
 * one, whatever window the person works in. The compositor is not asked for anything,
 * so the focus of the person stays where it is. */
#include <gtk/gtk.h>

static gboolean tell(gpointer data) {
  GtkWidget *window = data;
  GdkWindow *surface = gtk_widget_get_window(window);
  if (surface && gtk_widget_get_mapped(window) && !gtk_window_has_toplevel_focus(GTK_WINDOW(window))) {
    GdkEvent *event = gdk_event_new(GDK_FOCUS_CHANGE);
    event->focus_change.window = g_object_ref(surface);
    event->focus_change.send_event = TRUE;
    event->focus_change.in = TRUE;
    gdk_event_set_device(event, gdk_seat_get_keyboard(gdk_display_get_default_seat(gtk_widget_get_display(window))));
    gtk_widget_event(window, event);
    gdk_event_free(event);
  }
  g_object_unref(window);
  return G_SOURCE_REMOVE;
}

static gboolean on_signal(GSignalInvocationHint *hint, guint n, const GValue *values, gpointer data) {
  gpointer widget = g_value_get_object(&values[0]);
  if (GTK_IS_WINDOW(widget) && gtk_window_get_window_type(widget) == GTK_WINDOW_TOPLEVEL) g_idle_add(tell, g_object_ref(widget));
  return TRUE;
}

G_MODULE_EXPORT void gtk_module_init(gint *argc, gchar ***argv) {
  g_type_class_ref(GTK_TYPE_WIDGET);
  g_signal_add_emission_hook(g_signal_lookup("map", GTK_TYPE_WIDGET), 0, on_signal, NULL, NULL);
  g_signal_add_emission_hook(g_signal_lookup("focus-out-event", GTK_TYPE_WIDGET), 0, on_signal, NULL, NULL);
}
