from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [("dictionary", "0004_quarantine_demo_clips")]

    operations = [
        migrations.AddField(
            model_name="sign",
            name="is_import",
            field=models.BooleanField(default=False, editable=False, verbose_name="импорт с сайта"),
        ),
        migrations.AddField(
            model_name="sign",
            name="source_video",
            field=models.CharField(blank=True, editable=False, max_length=120, verbose_name="исходное видео"),
        ),
    ]
