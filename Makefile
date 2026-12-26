NAME = blur-my-shell
UUID = $(NAME)@eturkes.com
GETTEXT_DOMAIN = $(NAME)@aunetx
PREFIX ?= /usr/local
EXTENSION_DIR = $(PREFIX)/share/gnome-shell/extensions/$(UUID)
GJS ?= /usr/bin/gjs
GNOME_EXTENSIONS ?= /usr/bin/gnome-extensions
GLIB_COMPILE_SCHEMAS ?= /usr/bin/glib-compile-schemas
GLIB_COMPILE_RESOURCES ?= glib-compile-resources
VM_PATH = ~/Projects/shared/extensions
POT = po/$(GETTEXT_DOMAIN).pot
GRESOURCE = resources/$(NAME).gresource.xml
UI_SOURCES = $(shell find resources/ui -type f -name '*.ui' | sort)
EFFECT_I18N_SOURCES = $(shell find src/effects -type f -name '*.js' | sort)
PREFERENCES_I18N_SOURCES = $(shell find src/preferences -type f -name '*.js' | sort) src/prefs.js
SOURCE_DIRS = $(filter-out styles,$(patsubst src/%/,%,$(wildcard src/*/)))
# Preserve cascade order when bundling the component stylesheets.
STYLESHEETS = src/styles/panel.css \
	src/styles/dash.css \
	src/styles/popup/base.css \
	src/styles/popup/light.css \
	src/styles/popup/dark.css \
	src/styles/popup/menu-items.css \
	src/styles/popup/unblurred.css \
	src/styles/overview.css \
	src/styles/appfolders.css \
	src/styles/panel-light-text.css

.PHONY: build pack install user-install install-system check pot test-shell test-prefs test-vm remove clean


build: pack


pack: clean
	mkdir -p build/source
	cp -a src/. build/source/
	cp metadata.json LICENSE build/source/
	cp -a resources/icons resources/ui schemas build/source/
	$(GLIB_COMPILE_SCHEMAS) --strict build/source/schemas
	$(GLIB_COMPILE_RESOURCES) --sourcedir=resources --target=build/source/resources.gresource $(GRESOURCE)
# St does not give CSS @imports the priority of the extension stylesheet.
	awk 'BEGIN { for (r = 0; r <= 150; r++) printf ".bms-panel-radius-%d { border-radius: %dpx !important; }\n", r, r } \
		{ print }' $(STYLESHEETS) > build/source/stylesheet.css
	for catalog in po/*.po; do \
		language=$$(basename "$$catalog" .po); \
		mkdir -p "build/source/locale/$$language/LC_MESSAGES" || exit; \
		msgfmt "$$catalog" -o "build/source/locale/$$language/LC_MESSAGES/$(GETTEXT_DOMAIN).mo" || exit; \
	done
	cd build/source && $(GNOME_EXTENSIONS) pack -f . \
			--extra-source=LICENSE \
			--extra-source=icons \
			--extra-source=ui \
			--extra-source=resources.gresource \
			$(foreach dir,$(SOURCE_DIRS),--extra-source=./$(dir)) \
			--extra-source=locale \
			--schema=../../schemas/org.gnome.shell.extensions.$(NAME).gschema.xml \
			-o ..
	cd build/source && zip -q ../$(UUID).shell-extension.zip schemas/gschemas.compiled

# Installs the private UUID only; load updated modules with a fresh login.
install: user-install

user-install: pack
	GNOME_EXTENSIONS=$(GNOME_EXTENSIONS) ./scripts/install-personal.sh build/$(UUID).shell-extension.zip

# Use the same files as the personal archive, including its extension-local schema.
# Run make first so the build does not need system install permissions.
install-system:
	cd build/source && find extension.js prefs.js metadata.json LICENSE stylesheet.css \
		resources.gresource icons ui schemas locale $(SOURCE_DIRS) -type f \
		-exec sh -c 'for source do install -D -m 0644 "$$source" "$$0/$$source" || exit; done' \
		"$(abspath $(DESTDIR)$(EXTENSION_DIR))" {} +

check: build
	./tests/run.sh --stylesheet build/source/stylesheet.css


pot:
	xgettext --language=JavaScript --from-code=utf-8 --package-name=$(GETTEXT_DOMAIN) \
		--keyword=_ --keyword=ngettext:1,2 \
		--output=$(POT) $(EFFECT_I18N_SOURCES)
	xgettext --language=Glade --from-code=utf-8 --package-name=$(GETTEXT_DOMAIN) \
		--join-existing --output=$(POT) $(UI_SOURCES)
	xgettext --language=JavaScript --from-code=utf-8 --package-name=$(GETTEXT_DOMAIN) \
		--keyword=_ --keyword=ngettext:1,2 --join-existing \
		--output=$(POT) $(PREFERENCES_I18N_SOURCES)
	find po -maxdepth 1 -type f -name '*.po' -printf '%f\n' | \
		sed 's/\.po$$//' | sort > po/LINGUAS
	for catalog in po/*.po; do \
		msgmerge --update --backup=none --no-fuzzy-matching "$$catalog" $(POT); \
	done


TEST_SHELL_MODE ?= auto
test-shell: pack
	sh scripts/test-shell.sh "$(UUID)" "build/$(UUID).shell-extension.zip" "$(TEST_SHELL_MODE)"


test-prefs:
	$(GNOME_EXTENSIONS) prefs $(UUID)


test-vm: pack
	unzip -oq build/$(UUID).shell-extension.zip -d $(VM_PATH)/$(UUID)


remove:
	$(GNOME_EXTENSIONS) uninstall $(UUID)


clean:
	rm -rf build/ po/*.mo schemas/gschemas.compiled
