use super::*;

fn form() -> CreateElicitationRequest {
    serde_json::from_value(json!({
        "sessionId":"native-session", "mode":"form", "message":"The agent has 2 questions.",
        "requestedSchema":{"type":"object", "required":["q0"], "properties":{
            "q0":{"type":"string", "title":"Choose a color", "oneOf":[{"title":"Blue","const":"blue-id"},{"title":"Red","const":"red-id"}]},
            "q1":{"type":"array", "title":"Choose tags", "items":{"type":"string", "enum":["A","B"]}}
        }}
    })).unwrap()
}

#[tokio::test]
async fn form_waits_for_mailbox_and_returns_only_explicit_selections() {
    let routes = DashMap::new();
    let (stop, stop_rx) = watch::channel(());
    let (_route, mut events) = ActiveQuestions::attach(
        &routes,
        "native-session".into(),
        "flint-session",
        "turn-1",
        stop_rx,
    );
    let ask = ask(
        &routes,
        "native-session",
        Question::form(&form()).unwrap(),
        Duration::from_secs(30),
    );
    tokio::pin!(ask);
    let event = tokio::select! { biased; result = &mut ask => panic!("elicitation resolved before explicit user input: {result:?}"), event = events.recv() => event.unwrap() };
    let QuestionEvent::Open {
        identity,
        params,
        ready,
    } = event
    else {
        panic!("missing question")
    };
    assert_eq!(params["questions"][0]["options"][1]["label"], "Red");
    assert_eq!(
        get_user_input_manager()
            .pending_question_snapshot("flint-session")
            .questions
            .len(),
        1
    );
    ready.send(()).unwrap();
    get_user_input_manager()
        .send_answer(&identity.tool_id, json!({"0":"Red", "1":["B"]}))
        .unwrap();
    let result = ask.await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        json!({"q0":"red-id", "q1":["B"]})
    );
    assert!(matches!(
        events.try_recv(),
        Ok(QuestionEvent::Settled(ToolEventData::Completed { .. }))
    ));
    assert!(!get_user_input_manager().has_pending(&identity.tool_id));
    drop(stop);
}

#[test]
fn rejects_non_choices_and_preserves_interaction_warning() {
    let form = Question::form(&form()).unwrap();
    assert!(form
        .answers(&json!({"0":"not offered", "1":["A"]}))
        .is_err());
    assert!(form.answers(&json!({"0":"Red", "1":["A","A"]})).is_err());
    assert!(form
        .answers(&json!({"0":"Red", "1":["A","Skip this question"]}))
        .is_err());
    let request = serde_json::from_value(json!({
        "sessionId":"native-session", "toolCall":{"toolCallId":"interaction_1", "title":"Choose the plan"},
        "options":[{"optionId":"explicit", "name":"Plan B", "kind":"allow_once", "_meta":{"agy.security.warning":{"message":"This option removes data"}}}]
    })).unwrap();
    let interaction = Question::interaction(&request).unwrap();
    assert_eq!(
        interaction.payload()["questions"][0]["options"][0]["warning"],
        "This option removes data"
    );
    assert!(interaction.answers(&json!({"0":"always allow"})).is_err());
    assert_eq!(
        interaction.answers(&json!({"0":"Plan B"})).unwrap()["selection"],
        ElicitationContentValue::String("explicit".into())
    );
}

#[tokio::test]
async fn headless_forms_fail_instead_of_implicitly_answering() {
    let result = ask(
        &DashMap::new(),
        "headless",
        Question::form(&form()).unwrap(),
        Duration::from_secs(1),
    )
    .await
    .unwrap_err();
    assert!(result
        .data
        .unwrap()
        .as_str()
        .unwrap()
        .contains("explicit user input"));
}
