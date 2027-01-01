//! Readiness against the schema table, with a real server's collections.
use super::*;
use intercord_storage_mongo::schema::collections;
use mongodb::IndexModel;

/// The same index with its keys in the opposite order.
fn reversed(mut index: IndexModel) -> IndexModel {
    let mut keys = index.keys.into_iter().collect::<Vec<_>>();
    keys.reverse();
    index.keys = keys.into_iter().collect();
    index
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn readiness_requires_every_listed_collection_and_index() {
    let fixture = Fixture::create();
    let db = fixture.database();
    check(&fixture, true);
    for entry in collections() {
        fixture.rename(entry.name, "elsewhere");
        if ["message_search", "sign_ins"].contains(&entry.name) {
            // `--upgrade` makes it anew.
            assert_eq!(advice(&fixture).lines().count(), 1);
        } else {
            check(&fixture, !entry.required);
        }
        fixture.rename("elsewhere", entry.name);

        let rows = db.collection::<Document>(entry.name);
        for index in entry.indexes {
            let create = |model| rows.create_index(model).run().checked().index_name;
            rows.drop_index(create(index.model())).run().checked();
            if index.required {
                check(&fixture, false);
            } else {
                assert_eq!(advice(&fixture).lines().count(), 1, "{}", entry.name);
            }
            create(index.model());
        }
    }
    check(&fixture, true);
}

/// The server refuses to create an index beside one with the same name and other
/// options, so the advice has to drop that one first.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_advice_on_a_wrong_index_works() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut tried = 0;
    for entry in collections() {
        let rows = db.collection::<Document>(entry.name);
        for index in entry.indexes.iter().filter(|index| !index.required) {
            let good = index.model();
            let name = rows.create_index(good.clone()).run().checked().index_name;
            rows.drop_index(&name).run().checked();
            let mut bad = good.clone();
            bad.options = Some(
                mongodb::options::IndexOptions::builder()
                    .sparse(true)
                    .build(),
            );
            assert_eq!(rows.create_index(bad).run().checked().index_name, name);
            let error = rows.create_index(good.clone()).run().unwrap_err();
            assert!(
                matches!(error.kind.as_ref(),
                    mongodb::error::ErrorKind::Command(error) if error.code == 86),
                "{error}"
            );
            let text = advice(&fixture);
            let (_, commands) = text.split_once("shell: ").expect(&text);
            let (drop, create) = commands.split_once("; ").expect(&text);
            assert_eq!(drop, format!("db.{}.dropIndex(\"{name}\")", entry.name));
            let start = format!("db.{}.createIndex(", entry.name);
            assert!(create.starts_with(&start) && text.lines().count() == 1);
            rows.drop_index(&name).run().checked();
            rows.create_index(good).run().checked();
            check(&fixture, true);
            tried += 1;
        }
    }
    assert!(tried >= 5, "{tried}");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn readiness_requires_index_keys_in_order() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    for name in ["audit", "members"] {
        let entry = collections()
            .into_iter()
            .find(|entry| entry.name == name)
            .unwrap();
        let index = &entry.indexes[0];
        let rows = db.collection::<Document>(name);
        let create = |model| rows.create_index(model).run().checked().index_name;

        // The right keys and options, but the server cannot use this index
        // for the same queries.
        let wrong = create(reversed(index.model()));
        rows.drop_index(create(index.model())).run().checked();
        check(&fixture, false);
        port.reject(json!({"op":"ping"}), "unavailable");

        rows.drop_index(wrong).run().checked();
        create(index.model());
        check(&fixture, true);
        assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
    }
}
